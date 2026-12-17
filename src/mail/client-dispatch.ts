import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, rm } from 'node:fs/promises';
import { writeFileAtomic } from '../platform/atomic-write';
import { checkToken, HttpError, isLocalRequest, readJsonBody, sendJson } from '../ui/http';
import { log } from '../core/logger';
import {
  clipUtf16Safe,
  isValidChatId,
  isValidClientEmail,
  loadClientMailRoutesSafe,
  loadTrackedMailAddressesFromConfig,
  normalizeClientEmail,
  verifyEnabledRouteForParticipants,
  withClientMailRoutesLock,
  type ClientMailMode,
} from './client-routes';

export interface ClientMailContextMessage {
  senderType: 'user' | 'bot' | 'unknown';
  senderName: string;
  createTime: string;
  content: string;
}

export interface ClientMailContextRequest {
  chatId: string;
  routesRevision: string;
  matchedEmails: string[];
  allParticipants: string[];
  maxMessages: number;
}

export interface ClientMailContextResponse {
  chatId: string;
  label: string;
  mode: ClientMailMode;
  routesRevision: string;
  messages: ClientMailContextMessage[];
}

export interface ClientMailNotifyRequest {
  idempotencyKey: string;
  chatId: string;
  routesRevision: string;
  matchedEmails: string[];
  allParticipants: string[];
  markdown: string;
  allowRevisionDrift: boolean;
}

export interface ClientMailNotifyResponse {
  status: 'sent';
  chatId: string;
  messageId: string;
  routesRevision: string;
}

export interface ClientMailDispatchServerHandle {
  endpoint: string;
  token: string;
  close(): Promise<void>;
}

const CONTEXT_ALLOWED_FIELDS = new Set([
  'chatId',
  'routesRevision',
  'matchedEmails',
  'allParticipants',
  'maxMessages',
]);

const NOTIFY_ALLOWED_FIELDS = new Set([
  'idempotencyKey',
  'chatId',
  'routesRevision',
  'matchedEmails',
  'allParticipants',
  'markdown',
  'allowRevisionDrift',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:._-]{1,128}$/;
const MAX_MARKDOWN_CHARS = 12_000;
const MAX_PARTICIPANTS = 200;

function reqText(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, `invalid_${field}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new HttpError(400, `missing_${field}`);
  }
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `${field}_too_long`);
  }
  if (/\x00/.test(trimmed)) {
    throw new HttpError(400, `invalid_${field}`);
  }
  return trimmed;
}

function reqEmailArray(
  value: unknown,
  field: string,
  opts: { requireNonEmpty: boolean; maxCount: number },
): string[] {
  if (!Array.isArray(value)) {
    throw new HttpError(400, `invalid_${field}`);
  }
  if (value.length > opts.maxCount) {
    throw new HttpError(400, `${field}_too_many`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new HttpError(400, `invalid_${field}`);
    }
    const email = normalizeClientEmail(entry);
    if (!email || !isValidClientEmail(email)) {
      throw new HttpError(400, `invalid_${field}`);
    }
    if (!seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  if (opts.requireNonEmpty && out.length === 0) {
    throw new HttpError(400, `missing_${field}`);
  }
  return out;
}

function assertObjectWithAllowedFields(raw: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_payload');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, 'unknown_request_field');
    }
  }
  return obj;
}

export function validateContextRequest(raw: unknown): ClientMailContextRequest {
  const obj = assertObjectWithAllowedFields(raw, CONTEXT_ALLOWED_FIELDS);
  const chatId = reqText(obj.chatId, 'chat_id', 128);
  if (!isValidChatId(chatId)) {
    throw new HttpError(400, 'invalid_chat_id');
  }
  const routesRevision = reqText(obj.routesRevision, 'routes_revision', 64);
  if (!SHA256_HEX_RE.test(routesRevision)) {
    throw new HttpError(400, 'invalid_routes_revision');
  }
  const matchedEmails = reqEmailArray(obj.matchedEmails, 'matched_emails', {
    requireNonEmpty: true,
    maxCount: 50,
  });
  const allParticipants = reqEmailArray(obj.allParticipants, 'all_participants', {
    requireNonEmpty: true,
    maxCount: MAX_PARTICIPANTS,
  });
  const participantSet = new Set(allParticipants);
  for (const m of matchedEmails) {
    if (!participantSet.has(m)) {
      throw new HttpError(400, 'matched_email_missing_from_all_participants');
    }
  }
  let maxMessages = 20;
  if (obj.maxMessages !== undefined) {
    if (typeof obj.maxMessages !== 'number' || !Number.isInteger(obj.maxMessages)) {
      throw new HttpError(400, 'invalid_max_messages');
    }
    if (obj.maxMessages < 1 || obj.maxMessages > 25) {
      throw new HttpError(400, 'invalid_max_messages');
    }
    maxMessages = obj.maxMessages;
  }
  return { chatId, routesRevision, matchedEmails, allParticipants, maxMessages };
}

export function validateNotifyRequest(raw: unknown): ClientMailNotifyRequest {
  const obj = assertObjectWithAllowedFields(raw, NOTIFY_ALLOWED_FIELDS);
  const idempotencyKey = reqText(obj.idempotencyKey, 'idempotency_key', 128);
  if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    throw new HttpError(400, 'invalid_idempotency_key');
  }
  const chatId = reqText(obj.chatId, 'chat_id', 128);
  if (!isValidChatId(chatId)) {
    throw new HttpError(400, 'invalid_chat_id');
  }
  const routesRevision = reqText(obj.routesRevision, 'routes_revision', 64);
  if (!SHA256_HEX_RE.test(routesRevision)) {
    throw new HttpError(400, 'invalid_routes_revision');
  }
  const matchedEmails = reqEmailArray(obj.matchedEmails, 'matched_emails', {
    requireNonEmpty: true,
    maxCount: 50,
  });
  const allParticipants = reqEmailArray(obj.allParticipants, 'all_participants', {
    requireNonEmpty: true,
    maxCount: MAX_PARTICIPANTS,
  });
  const participantSet = new Set(allParticipants);
  for (const m of matchedEmails) {
    if (!participantSet.has(m)) {
      throw new HttpError(400, 'matched_email_missing_from_all_participants');
    }
  }
  const markdown = reqText(obj.markdown, 'markdown', MAX_MARKDOWN_CHARS);
  if (obj.allowRevisionDrift !== undefined && typeof obj.allowRevisionDrift !== 'boolean') {
    throw new HttpError(400, 'invalid_allow_revision_drift');
  }
  return {
    idempotencyKey,
    chatId,
    routesRevision,
    matchedEmails,
    allParticipants,
    markdown,
    allowRevisionDrift: Boolean(obj.allowRevisionDrift),
  };
}

export function deriveClientMailMessageUuid(idempotencyKey: string, chatId: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['client-mail-notify', idempotencyKey, chatId]))
    .digest('hex')
    .slice(0, 40);
}

const PERMANENT_GROUP_UNAUTH_FEISHU_CODES = new Set<number>([
  232025, // bot not in chat
  232001, // chat does not exist
  232028, // chat dissolved
  230002, // bot/user not in chat
  230006, // bot capability disabled / not in chat
  230027, // no permission to access chat
]);

function extractFeishuErrorCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; response?: { data?: { code?: unknown } } };
  const direct = typeof e.code === 'number' ? e.code : undefined;
  if (direct !== undefined) return direct;
  const nested = typeof e.response?.data?.code === 'number' ? e.response.data.code : undefined;
  return nested;
}

export interface ClientMailGatewayDeps {
  routesPath: string;
  mailNotifyConfigPath: string;
  isBotInChat: (chatId: string) => Promise<{ code?: number; data?: { is_in_chat?: boolean } }>;
  fetchRecentMessages: (
    chatId: string,
    maxMessages: number,
  ) => Promise<
    Array<{
      senderType?: 'user' | 'bot' | 'unknown';
      senderName?: string;
      senderId?: string;
      createdAt: string;
      content: string;
    }>
  >;
  sendMarkdownPost: (input: {
    chatId: string;
    markdown: string;
    uuid: string;
  }) => Promise<{ code?: number; data?: { message_id?: string } }>;
}

/**
 * Production authorization & execution handlers for the split-privilege client-mail gateway.
 * Extracted so unit and integration tests exercise the EXACT production authorization logic:
 *  - fail-closed mail-notify.json tracked addresses + client-mail-routes.json + revision + conflict check
 *  - live bot membership via im.v1.chatMembers.isInChat (NEVER chat.get!)
 *  - post-await route re-verification serialized under withClientMailRoutesLock to eliminate async TOCTOU
 */
export function createClientMailGatewayHandlers(deps: ClientMailGatewayDeps): {
  onContext: (payload: ClientMailContextRequest) => Promise<ClientMailContextResponse>;
  onNotify: (payload: ClientMailNotifyRequest) => Promise<ClientMailNotifyResponse>;
} {
  const checkRouteAndParticipants = (input: {
    chatId: string;
    routesRevision: string;
    matchedEmails: string[];
    allParticipants: string[];
    allowRevisionDrift?: boolean;
  }) => {
    const tracked = loadTrackedMailAddressesFromConfig(deps.mailNotifyConfigPath);
    if (!tracked.ok) {
      throw new HttpError(500, 'client_mail_tracked_addresses_unavailable');
    }
    const loaded = loadClientMailRoutesSafe(deps.routesPath, tracked.addresses);
    if (!loaded) {
      throw new HttpError(500, 'client_mail_routes_unavailable');
    }
    if (!input.allowRevisionDrift && loaded.revision !== input.routesRevision) {
      throw new HttpError(409, 'client_mail_routes_changed');
    }
    const routeCheck = verifyEnabledRouteForParticipants(
      loaded.data,
      input.chatId,
      input.matchedEmails,
      input.allParticipants,
    );
    if (!routeCheck.ok) {
      const status = routeCheck.code === 'client_mail_multi_client_conflict' ? 409 : 403;
      throw new HttpError(status, routeCheck.code);
    }
    return { route: routeCheck.route, revision: loaded.revision };
  };

  const verifyBotMembership = async (chatId: string): Promise<void> => {
    try {
      const res = await deps.isBotInChat(chatId);
      const code = typeof res?.code === 'number' ? res.code : 0;
      if (code !== 0) {
        if (PERMANENT_GROUP_UNAUTH_FEISHU_CODES.has(code)) {
          throw new HttpError(403, 'client_mail_group_unauthorized');
        }
        throw new HttpError(502, 'client_mail_group_verify_failed');
      }
      if (res?.data?.is_in_chat === false) {
        throw new HttpError(403, 'client_mail_group_unauthorized');
      }
      if (res?.data?.is_in_chat !== true) {
        throw new HttpError(502, 'client_mail_group_verify_failed');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const feishuCode = extractFeishuErrorCode(err);
      if (feishuCode !== undefined && PERMANENT_GROUP_UNAUTH_FEISHU_CODES.has(feishuCode)) {
        throw new HttpError(403, 'client_mail_group_unauthorized');
      }
      const httpStatus = Number((err as { response?: { status?: number } })?.response?.status ?? 0);
      if (httpStatus === 404) {
        throw new HttpError(403, 'client_mail_group_unauthorized');
      }
      log.warn('client-mail-gateway', 'group-verify-failed', {
        chatId,
        err: String(err),
      });
      throw new HttpError(502, 'client_mail_group_verify_failed');
    }
  };

  return {
    onContext: async (payload) => {
      // 1. Fast pre-check before hitting Feishu API.
      checkRouteAndParticipants(payload);
      // 2. Verify live bot membership via chatMembers.isInChat.
      await verifyBotMembership(payload.chatId);
      // 3. Re-verify under routes lock AFTER await so mid-flight revocation blocks fetch.
      await withClientMailRoutesLock(deps.routesPath, async () => {
        checkRouteAndParticipants(payload);
      });
      // 4. Fetch bounded read-only group messages (fail explicitly on error, never silent []).
      let quoted;
      try {
        quoted = await deps.fetchRecentMessages(payload.chatId, payload.maxMessages);
      } catch (err) {
        const feishuCode = extractFeishuErrorCode(err);
        if (feishuCode !== undefined && PERMANENT_GROUP_UNAUTH_FEISHU_CODES.has(feishuCode)) {
          throw new HttpError(403, 'client_mail_group_unauthorized');
        }
        log.warn('client-mail-gateway', 'context-fetch-failed', {
          chatId: payload.chatId,
          err: String(err),
        });
        throw new HttpError(502, 'client_mail_context_fetch_failed');
      }
      // 5. Final check under lock right before returning sensitive group messages.
      const { route, revision } = await withClientMailRoutesLock(deps.routesPath, async () =>
        checkRouteAndParticipants(payload),
      );
      const messages = quoted.map((item) => ({
        senderType: item.senderType ?? ('unknown' as const),
        senderName: clipUtf16Safe(item.senderName || item.senderId || 'member', 80) || 'member',
        createTime: clipUtf16Safe(item.createdAt, 40),
        content: clipUtf16Safe(item.content, 600),
      }));
      log.info('client-mail-gateway', 'context-served', {
        chatId: payload.chatId,
        count: messages.length,
        mode: route.mode,
      });
      return {
        chatId: payload.chatId,
        label: route.label,
        mode: route.mode,
        routesRevision: revision,
        messages,
      };
    },
    onNotify: async (payload) => {
      // 1. Fast pre-check before hitting Feishu API.
      checkRouteAndParticipants(payload);
      // 2. Verify live bot membership via chatMembers.isInChat.
      await verifyBotMembership(payload.chatId);
      const uuid = deriveClientMailMessageUuid(payload.idempotencyKey, payload.chatId);
      // 3. Re-verify AND execute send strictly serialized against concurrent /mail or /remove revocations.
      return withClientMailRoutesLock(deps.routesPath, async () => {
        const { revision } = checkRouteAndParticipants(payload);
        let messageId = '';
        try {
          const res = await deps.sendMarkdownPost({
            chatId: payload.chatId,
            markdown: payload.markdown,
            uuid,
          });
          const code = typeof res?.code === 'number' ? res.code : 0;
          if (code !== 0) {
            if (PERMANENT_GROUP_UNAUTH_FEISHU_CODES.has(code)) {
              throw new HttpError(403, 'client_mail_group_unauthorized');
            }
            throw new Error(`feishu_code_${code}`);
          }
          messageId = String(res?.data?.message_id ?? '').trim();
        } catch (err) {
          if (err instanceof HttpError) throw err;
          const feishuCode = extractFeishuErrorCode(err);
          if (feishuCode !== undefined && PERMANENT_GROUP_UNAUTH_FEISHU_CODES.has(feishuCode)) {
            throw new HttpError(403, 'client_mail_group_unauthorized');
          }
          log.warn('client-mail-gateway', 'notify-send-failed', {
            chatId: payload.chatId,
            err: String(err),
          });
          throw new HttpError(502, 'client_mail_notify_send_failed');
        }
        if (!messageId) {
          throw new HttpError(502, 'client_mail_notify_receipt_missing');
        }
        log.info('client-mail-gateway', 'notify-sent', {
          chatId: payload.chatId,
          messageId,
        });
        return {
          status: 'sent' as const,
          chatId: payload.chatId,
          messageId,
          routesRevision: revision,
        };
      });
    },
  };
}

/**
 * Authenticated loopback-only gateway for the split-privilege client-mail pipeline.
 *
 * Security invariant: external mail / web forms NEVER invoke an interactive Agent or
 * synthetic owner turn here. This gateway exposes ONLY:
 *  - POST /context: bounded read-only group history after live route + group verification
 *  - POST /notify:  idempotent (Feishu uuid) markdown post delivery after live verification
 */
export async function startClientMailDispatchServer(options: {
  endpointFile: string;
  onContext: (payload: ClientMailContextRequest) => Promise<ClientMailContextResponse>;
  onNotify: (payload: ClientMailNotifyRequest) => Promise<ClientMailNotifyResponse>;
}): Promise<ClientMailDispatchServerHandle> {
  const token = randomBytes(32).toString('hex');
  let expectedHost = '';

  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host;
      const hasOriginHeader = Object.prototype.hasOwnProperty.call(req.headers, 'origin');
      if (
        !isLocalRequest(req) ||
        hasOriginHeader ||
        typeof host !== 'string' ||
        !expectedHost ||
        host !== expectedHost
      ) {
        throw new HttpError(403, 'local_cli_only');
      }
      if (!checkToken(req, new URL('http://127.0.0.1'), token)) {
        throw new HttpError(401, 'invalid_dispatch_token');
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'POST') {
        throw new HttpError(404, 'unknown_dispatch_operation');
      }
      if (url.pathname === '/context') {
        const rawBody = await readJsonBody(req);
        const payload = validateContextRequest(rawBody);
        const result = await options.onContext(payload);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (url.pathname === '/notify') {
        const rawBody = await readJsonBody(req);
        const payload = validateNotifyRequest(rawBody);
        const result = await options.onNotify(payload);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      throw new HttpError(404, 'unknown_dispatch_operation');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const code =
        error instanceof HttpError && /^[a-z0-9_]+$/.test(error.message)
          ? error.message
          : 'client_mail_gateway_failed';
      log.warn('client-mail-gateway', 'request-failed', { status, code });
      sendJson(res, status, { ok: false, error: code });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = (server.address() as AddressInfo).port;
  expectedHost = `127.0.0.1:${port}`;
  const endpoint = `http://${expectedHost}`;
  try {
    await writeFileAtomic(options.endpointFile, JSON.stringify({ endpoint, token }), { mode: 0o600 });
  } catch (error) {
    server.close();
    throw error;
  }

  return {
    endpoint,
    token,
    async close() {
      await new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose())),
      );
      const current = JSON.parse(await readFile(options.endpointFile, 'utf8').catch(() => '{}'));
      if (current.token === token) {
        await rm(options.endpointFile, { force: true });
      }
    },
  };
}
