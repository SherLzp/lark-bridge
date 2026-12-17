import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../platform/atomic-write';
import { log } from '../core/logger';

export type ClientMailMode = 'auto_draft' | 'notify_only';

export interface ClientMailRoute {
  chatId: string;
  label: string;
  enabled: boolean;
  emails: string[];
  mode: ClientMailMode;
  updatedAt: string;
}

export interface ClientMailRoutesFile {
  version: 1;
  routes: ClientMailRoute[];
}

export interface LoadedClientMailRoutes {
  data: ClientMailRoutesFile;
  revision: string;
}

export type TrackedAddressesResult =
  | { ok: true; addresses: Set<string> }
  | { ok: false; error: string };

export type ParticipantRouteCheckResult =
  | { ok: true; route: ClientMailRoute }
  | { ok: false; code: 'client_mail_route_not_enabled' | 'client_mail_multi_client_conflict' };

const CHAT_ID_RE = /^oc_[A-Za-z0-9]{8,64}$/;
const EMAIL_RE = /^[^\s@,;<>()[\]\\"]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export const MAX_ROUTES_BYTES = 256 * 1024;
const MAX_LABEL_LEN = 120;
const MAX_EMAILS_PER_ROUTE = 50;
export const EMPTY_ROUTES_REVISION = createHash('sha256').update('').digest('hex');

const inProcessLocks = new Map<string, Promise<unknown>>();

export class ClientMailRouteError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ClientMailRouteError';
  }
}

export function normalizeClientEmail(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const angle = /<([^<>]+)>/.exec(trimmed);
  const candidate = (angle ? angle[1] : trimmed) ?? '';
  return candidate.trim().toLowerCase();
}

export function isValidClientEmail(raw: string): boolean {
  const email = normalizeClientEmail(raw);
  return email.length <= 254 && EMAIL_RE.test(email);
}

export function isValidChatId(raw: string): boolean {
  return CHAT_ID_RE.test(raw.trim());
}

export function parseEmailArguments(
  rawTokens: string[],
  disallowedEmails: ReadonlySet<string> = new Set(),
): string[] {
  const pieces = rawTokens
    .flatMap((token) => token.split(/[,;\s]+/))
    .map((part) => part.trim())
    .filter(Boolean);
  if (pieces.length === 0) {
    throw new ClientMailRouteError('empty_emails', '请至少提供一个有效的邮箱地址。');
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  const normalizedDisallowed = new Set(
    [...disallowedEmails].map((addr) => normalizeClientEmail(addr)).filter(Boolean),
  );
  for (const piece of pieces) {
    const email = normalizeClientEmail(piece);
    if (!isValidClientEmail(email)) {
      throw new ClientMailRouteError('invalid_email', `邮箱格式无效：${piece}`);
    }
    if (normalizedDisallowed.has(email)) {
      throw new ClientMailRouteError('disallowed_own_email', `不能将本方监控邮箱绑定为客户邮箱：${email}`);
    }
    if (!seen.has(email)) {
      seen.add(email);
      normalized.push(email);
    }
  }
  if (normalized.length > MAX_EMAILS_PER_ROUTE) {
    throw new ClientMailRouteError('too_many_emails', `单个群最多绑定 ${MAX_EMAILS_PER_ROUTE} 个邮箱。`);
  }
  return normalized;
}

export function clipUtf16Safe(input: string, maxUnits: number): string {
  const limit = Math.max(0, Math.floor(maxUnits));
  if (limit === 0 || !input) return '';
  let out = '';
  let units = 0;
  for (let i = 0; i < input.length; ) {
    const code = input.charCodeAt(i);
    // Drop lone surrogates so downstream strict UTF-8 encoders (e.g. Python) never crash.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (units + 2 > limit) break;
        out += input.slice(i, i + 2);
        units += 2;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    }
    if (units + 1 > limit) break;
    out += input[i];
    units += 1;
    i += 1;
  }
  return out;
}

const SYSTEM_ROOT_UID = (() => {
  if (process.platform === 'win32') return 0;
  try {
    return statSync('/usr').uid;
  } catch {
    return 0;
  }
})();

function assertTrustedAncestorChain(filePath: string): void {
  if (!isAbsolute(filePath)) {
    throw new ClientMailRouteError('routes_path_not_absolute', 'private config path must be absolute');
  }
  if (filePath.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')) {
    throw new ClientMailRouteError('parent_dir_untrusted', 'private config path must not contain dot segments');
  }
  const resolved = resolve(filePath);
  const immediateParent = dirname(resolved);
  const uid =
    process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : undefined;

  let cur = immediateParent;
  let isImmediate = true;
  for (let depth = 0; depth < 64; depth++) {
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const next = dirname(cur);
        if (next === cur) return;
        cur = next;
        isImmediate = false;
        continue;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ClientMailRouteError(
        'parent_dir_untrusted',
        'config ancestor directory must be a real non-symlink directory',
      );
    }
    if (process.platform !== 'win32' && uid !== undefined) {
      const writableByGroupOrOther = (st.mode & 0o022) !== 0;
      const isSystemRoot = st.uid === 0 || st.uid === SYSTEM_ROOT_UID;
      if (isImmediate) {
        if (st.uid !== uid || writableByGroupOrOther) {
          throw new ClientMailRouteError(
            'parent_dir_untrusted',
            'config parent directory must be owned by current user and not group/world writable',
          );
        }
      } else {
        const ownerOk = st.uid === uid || isSystemRoot;
        const rootStickyDir = isSystemRoot && (st.mode & 0o1000) !== 0;
        if (!ownerOk || (writableByGroupOrOther && !rootStickyDir)) {
          throw new ClientMailRouteError(
            'parent_dir_untrusted',
            'config ancestor directory has untrusted owner or write permissions',
          );
        }
      }
    }
    const next = dirname(cur);
    if (next === cur) return;
    cur = next;
    isImmediate = false;
  }
  throw new ClientMailRouteError('parent_dir_untrusted', 'config ancestor chain exceeded maximum depth');
}

function readPrivateFileSingleFd(
  filePath: string,
  maxBytes = MAX_ROUTES_BYTES,
): { text: string; revision: string } | null {
  assertTrustedAncestorChain(filePath);
  const resolved = resolve(filePath);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(resolved, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new ClientMailRouteError('routes_file_not_regular', 'file must be a regular non-symlink file');
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ClientMailRouteError('routes_file_not_regular', 'file must be a regular file');
    }
    if (process.platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid;
      if (st.uid !== uid || (st.mode & 0o077) !== 0) {
        throw new ClientMailRouteError(
          'routes_file_insecure',
          'file must be owned by current user with mode 0600',
        );
      }
    }
    if (st.size > maxBytes) {
      throw new ClientMailRouteError('routes_file_too_large', 'file exceeds size limit');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.alloc(Math.min(65_536, maxBytes + 1));
    while (true) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new ClientMailRouteError('routes_file_too_large', 'file exceeds size limit');
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const rawBytes = Buffer.concat(chunks, total);
    const revision = createHash('sha256').update(rawBytes).digest('hex');
    return { text: rawBytes.toString('utf8'), revision };
  } finally {
    closeSync(fd);
  }
}

function validateRoutesObject(
  raw: unknown,
  disallowedEmails: ReadonlySet<string> = new Set(),
): ClientMailRoutesFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ClientMailRouteError('invalid_schema', 'client-mail-routes root must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.routes)) {
    throw new ClientMailRouteError('invalid_schema', 'client-mail-routes requires version=1 and routes array');
  }
  const normalizedDisallowed = new Set(
    [...disallowedEmails].map((addr) => normalizeClientEmail(addr)).filter(Boolean),
  );
  const seenChats = new Set<string>();
  const enabledEmailOwners = new Map<string, string>();
  const routes: ClientMailRoute[] = [];

  for (const item of obj.routes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ClientMailRouteError('invalid_route', 'route entry must be an object');
    }
    const r = item as Record<string, unknown>;
    const chatId = typeof r.chatId === 'string' ? r.chatId.trim() : '';
    if (!isValidChatId(chatId)) {
      throw new ClientMailRouteError('invalid_chat_id', `invalid chatId: ${chatId}`);
    }
    if (seenChats.has(chatId)) {
      throw new ClientMailRouteError('duplicate_chat_id', `duplicate route for chatId: ${chatId}`);
    }
    seenChats.add(chatId);

    const labelRaw = typeof r.label === 'string' ? r.label.trim() : '';
    const label = clipUtf16Safe(labelRaw || chatId, MAX_LABEL_LEN) || chatId;
    if (r.enabled !== undefined && typeof r.enabled !== 'boolean') {
      throw new ClientMailRouteError('invalid_enabled', `invalid enabled flag for ${chatId}`);
    }
    const enabled = r.enabled ?? true;
    const modeRaw = r.mode === undefined ? 'auto_draft' : r.mode;
    if (modeRaw !== 'auto_draft' && modeRaw !== 'notify_only') {
      throw new ClientMailRouteError('invalid_mode', `invalid mode for ${chatId}`);
    }
    if (!Array.isArray(r.emails)) {
      throw new ClientMailRouteError('invalid_emails', `emails must be an array for ${chatId}`);
    }
    const emails: string[] = [];
    const seenInRoute = new Set<string>();
    for (const rawEmail of r.emails) {
      if (typeof rawEmail !== 'string') {
        throw new ClientMailRouteError('invalid_email', `non-string email in ${chatId}`);
      }
      const email = normalizeClientEmail(rawEmail);
      if (!isValidClientEmail(email)) {
        throw new ClientMailRouteError('invalid_email', `invalid email ${rawEmail} in ${chatId}`);
      }
      if (normalizedDisallowed.has(email)) {
        throw new ClientMailRouteError('disallowed_own_email', `own tracked address cannot be routed: ${email}`);
      }
      if (!seenInRoute.has(email)) {
        seenInRoute.add(email);
        emails.push(email);
      }
    }
    if (emails.length > MAX_EMAILS_PER_ROUTE) {
      throw new ClientMailRouteError('too_many_emails', `too many emails in ${chatId}`);
    }
    if (enabled) {
      for (const email of emails) {
        const owner = enabledEmailOwners.get(email);
        if (owner && owner !== chatId) {
          throw new ClientMailRouteError(
            'duplicate_enabled_email',
            `邮箱 ${email} 已绑定到群 ${owner}，不能重复绑定到 ${chatId}。`,
          );
        }
        enabledEmailOwners.set(email, chatId);
      }
    }
    const updatedAt =
      typeof r.updatedAt === 'string' && r.updatedAt.trim()
        ? r.updatedAt.trim()
        : new Date().toISOString();
    routes.push({ chatId, label, enabled, emails, mode: modeRaw, updatedAt });
  }

  return { version: 1, routes };
}

export function loadClientMailRoutesWithRevision(
  filePath: string,
  disallowedEmails: ReadonlySet<string> = new Set(),
): LoadedClientMailRoutes {
  const read = readPrivateFileSingleFd(filePath, MAX_ROUTES_BYTES);
  if (read === null) {
    return { data: { version: 1, routes: [] }, revision: EMPTY_ROUTES_REVISION };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    throw new ClientMailRouteError('invalid_json', 'client-mail-routes JSON parse failed');
  }
  return {
    data: validateRoutesObject(parsed, disallowedEmails),
    revision: read.revision,
  };
}

export function loadClientMailRoutes(
  filePath: string,
  disallowedEmails: ReadonlySet<string> = new Set(),
): ClientMailRoutesFile {
  return loadClientMailRoutesWithRevision(filePath, disallowedEmails).data;
}

export function loadClientMailRoutesSafe(
  filePath: string,
  disallowedEmails: ReadonlySet<string> = new Set(),
): LoadedClientMailRoutes | null {
  try {
    return loadClientMailRoutesWithRevision(filePath, disallowedEmails);
  } catch (err) {
    log.warn('client-mail-routes', 'load-failed', {
      code: err instanceof ClientMailRouteError ? err.code : 'load_error',
    });
    return null;
  }
}

export async function saveClientMailRoutes(
  filePath: string,
  data: ClientMailRoutesFile,
  disallowedEmails: ReadonlySet<string> = new Set(),
): Promise<ClientMailRoutesFile> {
  if (!isAbsolute(filePath)) {
    throw new ClientMailRouteError('routes_path_not_absolute', 'client-mail-routes path must be absolute');
  }
  assertTrustedAncestorChain(filePath);
  const validated = validateRoutesObject(data, disallowedEmails);
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_ROUTES_BYTES) {
    throw new ClientMailRouteError('routes_file_too_large', '路由配置体积超过上限（256 KiB）。');
  }
  await writeFileAtomic(filePath, payload, { mode: 0o600 });
  return validated;
}

export async function withClientMailRoutesLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withRoutesLock(filePath, fn);
}

async function withRoutesLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  if (!isAbsolute(filePath)) {
    throw new ClientMailRouteError('routes_path_not_absolute', 'client-mail-routes path must be absolute');
  }
  const resolved = resolve(filePath);
  const runUnderCrossProcessLock = async (): Promise<T> => {
    const parent = dirname(resolved);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    assertTrustedAncestorChain(resolved);
    const lockTarget = `${resolved}.locktarget`;
    try {
      const lst = lstatSync(lockTarget);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new ClientMailRouteError('routes_file_not_regular', 'locktarget must be a regular non-symlink file');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    await writeFile(lockTarget, '', { flag: 'a', mode: 0o600 });
    await chmod(lockTarget, 0o600);
    const release = await lockfile.lock(lockTarget, {
      realpath: false,
      stale: 15_000,
      retries: { retries: 25, minTimeout: 20, maxTimeout: 120 },
    });
    try {
      return await fn();
    } finally {
      await release().catch(() => {});
    }
  };

  const prev = inProcessLocks.get(resolved) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const gate = new Promise<void>((res) => {
    releaseInProcess = res;
  });
  const tail = prev.catch(() => undefined).then(() => gate);
  inProcessLocks.set(resolved, tail);
  await prev.catch(() => undefined);
  try {
    return await runUnderCrossProcessLock();
  } finally {
    releaseInProcess();
    if (inProcessLocks.get(resolved) === tail) {
      inProcessLocks.delete(resolved);
    }
  }
}

export function findRouteByChatId(
  data: ClientMailRoutesFile,
  chatId: string,
): ClientMailRoute | undefined {
  const target = chatId.trim();
  return data.routes.find((r) => r.chatId === target);
}

export function findEnabledRouteForChat(
  data: ClientMailRoutesFile,
  chatId: string,
  matchedEmails: string[],
): ClientMailRoute | null {
  const route = findRouteByChatId(data, chatId);
  if (!route || !route.enabled || route.emails.length === 0) return null;
  const routeEmails = new Set(route.emails);
  const normalizedMatched = matchedEmails.map((e) => normalizeClientEmail(e)).filter(Boolean);
  if (normalizedMatched.length === 0) return null;
  if (!normalizedMatched.every((email) => routeEmails.has(email))) {
    return null;
  }
  return route;
}

export function verifyEnabledRouteForParticipants(
  data: ClientMailRoutesFile,
  chatId: string,
  matchedEmails: string[],
  allParticipants: string[],
): ParticipantRouteCheckResult {
  const route = findEnabledRouteForChat(data, chatId, matchedEmails);
  if (!route) {
    return { ok: false, code: 'client_mail_route_not_enabled' };
  }
  const participantSet = new Set(
    [...matchedEmails, ...allParticipants].map((e) => normalizeClientEmail(e)).filter(Boolean),
  );
  for (const other of data.routes) {
    if (!other.enabled || other.chatId === route.chatId) continue;
    for (const email of other.emails) {
      if (participantSet.has(email)) {
        return { ok: false, code: 'client_mail_multi_client_conflict' };
      }
    }
  }
  return { ok: true, route };
}

export async function bindClientMailRoute(
  filePath: string,
  input: {
    chatId: string;
    label: string;
    emails: string[];
    mode?: ClientMailMode;
    enabled?: boolean;
    disallowedEmails?: ReadonlySet<string>;
  },
): Promise<ClientMailRoute> {
  return withRoutesLock(filePath, async () => {
    const disallowed = input.disallowedEmails ?? new Set<string>();
    const data = loadClientMailRoutes(filePath, disallowed);
    const chatId = input.chatId.trim();
    if (!isValidChatId(chatId)) {
      throw new ClientMailRouteError('invalid_chat_id', '只能在飞书群聊中绑定客户邮箱。');
    }
    const emails = parseEmailArguments(input.emails, disallowed);
    const now = new Date().toISOString();
    const existing = findRouteByChatId(data, chatId);
    const label = (input.label.trim() || existing?.label || chatId).slice(0, MAX_LABEL_LEN);
    const nextRoute: ClientMailRoute = {
      chatId,
      label,
      enabled: input.enabled ?? true,
      emails,
      mode: input.mode ?? existing?.mode ?? 'auto_draft',
      updatedAt: now,
    };
    const nextRoutes = existing
      ? data.routes.map((r) => (r.chatId === chatId ? nextRoute : r))
      : [...data.routes, nextRoute];
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowed);
    return nextRoute;
  });
}

export async function addClientMailEmails(
  filePath: string,
  input: {
    chatId: string;
    label: string;
    emails: string[];
    disallowedEmails?: ReadonlySet<string>;
  },
): Promise<ClientMailRoute> {
  return withRoutesLock(filePath, async () => {
    const disallowed = input.disallowedEmails ?? new Set<string>();
    const data = loadClientMailRoutes(filePath, disallowed);
    const chatId = input.chatId.trim();
    if (!isValidChatId(chatId)) {
      throw new ClientMailRouteError('invalid_chat_id', '只能在飞书群聊中绑定客户邮箱。');
    }
    const toAdd = parseEmailArguments(input.emails, disallowed);
    const existing = findRouteByChatId(data, chatId);
    const merged = [...new Set([...(existing?.emails ?? []), ...toAdd])];
    if (merged.length > MAX_EMAILS_PER_ROUTE) {
      throw new ClientMailRouteError('too_many_emails', `单个群最多绑定 ${MAX_EMAILS_PER_ROUTE} 个邮箱。`);
    }
    const label = (input.label.trim() || existing?.label || chatId).slice(0, MAX_LABEL_LEN);
    const nextRoute: ClientMailRoute = {
      chatId,
      label,
      enabled: existing ? existing.enabled : true,
      emails: merged,
      mode: existing?.mode ?? 'auto_draft',
      updatedAt: new Date().toISOString(),
    };
    const nextRoutes = existing
      ? data.routes.map((r) => (r.chatId === chatId ? nextRoute : r))
      : [...data.routes, nextRoute];
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowed);
    return nextRoute;
  });
}

export async function unbindClientMailEmails(
  filePath: string,
  input: {
    chatId: string;
    emails: string[];
    disallowedEmails?: ReadonlySet<string>;
  },
): Promise<{ route: ClientMailRoute | null; removed: string[] }> {
  return withRoutesLock(filePath, async () => {
    const disallowed = input.disallowedEmails ?? new Set<string>();
    const data = loadClientMailRoutes(filePath, disallowed);
    const chatId = input.chatId.trim();
    const existing = findRouteByChatId(data, chatId);
    if (!existing) {
      return { route: null, removed: [] };
    }
    const removeSet = new Set(parseEmailArguments(input.emails));
    const removed = existing.emails.filter((e) => removeSet.has(e));
    const remaining = existing.emails.filter((e) => !removeSet.has(e));
    if (remaining.length === 0) {
      const nextRoutes = data.routes.filter((r) => r.chatId !== chatId);
      await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowed);
      return { route: null, removed };
    }
    const updated: ClientMailRoute = {
      ...existing,
      emails: remaining,
      updatedAt: new Date().toISOString(),
    };
    const nextRoutes = data.routes.map((r) => (r.chatId === chatId ? updated : r));
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowed);
    return { route: updated, removed };
  });
}

export async function removeClientMailRoute(
  filePath: string,
  chatId: string,
  disallowedEmails: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  return withRoutesLock(filePath, async () => {
    const data = loadClientMailRoutes(filePath, disallowedEmails);
    const target = chatId.trim();
    const nextRoutes = data.routes.filter((r) => r.chatId !== target);
    if (nextRoutes.length === data.routes.length) return false;
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowedEmails);
    return true;
  });
}

export async function setClientMailRouteEnabled(
  filePath: string,
  chatId: string,
  enabled: boolean,
  disallowedEmails: ReadonlySet<string> = new Set(),
): Promise<ClientMailRoute | null> {
  return withRoutesLock(filePath, async () => {
    const data = loadClientMailRoutes(filePath, disallowedEmails);
    const target = chatId.trim();
    const existing = findRouteByChatId(data, target);
    if (!existing) return null;
    const updated: ClientMailRoute = {
      ...existing,
      enabled,
      updatedAt: new Date().toISOString(),
    };
    const nextRoutes = data.routes.map((r) => (r.chatId === target ? updated : r));
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowedEmails);
    return updated;
  });
}

export async function setClientMailRouteMode(
  filePath: string,
  chatId: string,
  mode: ClientMailMode,
  disallowedEmails: ReadonlySet<string> = new Set(),
): Promise<ClientMailRoute | null> {
  return withRoutesLock(filePath, async () => {
    const data = loadClientMailRoutes(filePath, disallowedEmails);
    const target = chatId.trim();
    const existing = findRouteByChatId(data, target);
    if (!existing) return null;
    const updated: ClientMailRoute = {
      ...existing,
      mode,
      updatedAt: new Date().toISOString(),
    };
    const nextRoutes = data.routes.map((r) => (r.chatId === target ? updated : r));
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, disallowedEmails);
    return updated;
  });
}

/**
 * Pause an existing enabled client-mail route when revoking group authorization (e.g. `/remove group`).
 * Does NOT depend on mail-notify.json so revocation never fails-open when mail-notify config is broken;
 * throws on corrupt/unwritable routes files so callers never silently leave a dangling enabled route.
 */
export async function pauseClientMailRouteForRevocation(
  filePath: string,
  chatId: string,
): Promise<{ paused: boolean }> {
  const target = chatId.trim();
  if (!isValidChatId(target)) {
    return { paused: false };
  }
  return withRoutesLock(filePath, async () => {
    const read = readPrivateFileSingleFd(filePath, MAX_ROUTES_BYTES);
    if (read === null) {
      return { paused: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch (err) {
      throw new ClientMailRouteError(
        'invalid_json',
        `failed to parse client-mail-routes.json: ${String(err)}`,
      );
    }
    const data = validateRoutesObject(parsed, new Set());
    const existing = findRouteByChatId(data, target);
    if (!existing || !existing.enabled) {
      return { paused: false };
    }
    const updated: ClientMailRoute = {
      ...existing,
      enabled: false,
      updatedAt: new Date().toISOString(),
    };
    const nextRoutes = data.routes.map((r) => (r.chatId === target ? updated : r));
    await saveClientMailRoutes(filePath, { version: 1, routes: nextRoutes }, new Set());
    return { paused: true };
  });
}

export function loadTrackedMailAddressesFromConfig(
  mailNotifyConfigPath: string,
): TrackedAddressesResult {
  try {
    const read = readPrivateFileSingleFd(mailNotifyConfigPath, MAX_ROUTES_BYTES);
    if (read === null) {
      return { ok: false, error: 'mail_notify_config_missing' };
    }
    const parsed = JSON.parse(read.text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'mail-notify.json root must be an object' };
    }
    if (parsed.trackedAddresses === undefined) {
      return { ok: false, error: 'mail_notify_tracked_addresses_missing' };
    }
    if (!Array.isArray(parsed.trackedAddresses)) {
      return { ok: false, error: 'mail-notify.json trackedAddresses must be an array' };
    }
    const addresses = new Set<string>();
    for (const item of parsed.trackedAddresses) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'mail-notify.json trackedAddresses contains non-string entry' };
      }
      const norm = normalizeClientEmail(item);
      if (!isValidClientEmail(norm)) {
        return { ok: false, error: 'mail-notify.json trackedAddresses contains invalid email' };
      }
      addresses.add(norm);
    }
    return { ok: true, addresses };
  } catch (err) {
    const code = err instanceof ClientMailRouteError ? err.code : 'read_error';
    return { ok: false, error: code };
  }
}

export function clientMailRoutesPathForProfileDir(profileDir: string): string {
  return resolve(profileDir, 'client-mail-routes.json');
}

export function clientMailDispatchEndpointPathForProfileDir(profileDir: string): string {
  return resolve(profileDir, 'client-mail-dispatch.json');
}

export function mailNotifyConfigPathForProfileDir(profileDir: string): string {
  return resolve(profileDir, 'mail-notify.json');
}

export function escapeMarkdownLabel(raw: string): string {
  return (
    clipUtf16Safe(
      raw.replace(/[\r\n\t]+/g, ' ').replace(/([\\*_`[\]<>|])/g, '\\$1').trim(),
      MAX_LABEL_LEN,
    ) || '-'
  );
}

export function formatClientMailMode(mode: ClientMailMode): string {
  return mode === 'auto_draft' ? '自动写草稿并汇报' : '仅群内提醒（不自动写草稿）';
}

export function formatClientMailRouteSummary(route: ClientMailRoute): string {
  const state = route.enabled ? '已开启' : '已暂停（来信将回归通用邮件处理群）';
  return [
    `**本群客户邮件对接（${escapeMarkdownLabel(route.label)}）**`,
    `- 状态：${state}`,
    `- 模式：${formatClientMailMode(route.mode)}`,
    `- 绑定邮箱：${route.emails.map((e) => `\`${e}\``).join('、')}`,
    `- 更新时间：${route.updatedAt}`,
  ].join('\n');
}

export function formatAllClientMailRoutes(data: ClientMailRoutesFile): string {
  if (data.routes.length === 0) {
    return '当前还没有绑定任何客户专属群。请在对应客户群中发送 `/mail bind <客户邮箱>` 开启。';
  }
  const lines = [`**已配置的客户专属群邮件对接（共 ${data.routes.length} 个群）**`, ''];
  for (const route of data.routes) {
    const badge = route.enabled ? '开启' : '暂停';
    const mode = route.mode === 'auto_draft' ? '自动草稿' : '仅提醒';
    lines.push(
      `- **${escapeMarkdownLabel(route.label)}** (\`${route.chatId}\`) | ${badge} | ${mode} | ${route.emails.map((e) => `\`${e}\``).join(', ')}`,
    );
  }
  return lines.join('\n');
}
