import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';
import { fetchChatContext } from '../../../src/bot/quote';
import {
  createClientMailGatewayHandlers,
  deriveClientMailMessageUuid,
  measureSerializedMessageCreateBytes,
  startClientMailDispatchServer,
  validateContextRequest,
  validateNotifyRequest,
  type BotChatListPageResponse,
  type ClientMailContextRequest,
  type ClientMailNotifyRequest,
} from '../../../src/mail/client-dispatch';
import {
  bindClientMailRoute,
  loadClientMailRoutesWithRevision,
  setClientMailRouteEnabled,
} from '../../../src/mail/client-routes';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const SAMPLE_REV = 'a'.repeat(64);

function sampleContextReq(overrides: Partial<ClientMailContextRequest> = {}): ClientMailContextRequest {
  return {
    chatId: 'oc_1111111111111111',
    routesRevision: SAMPLE_REV,
    matchedEmails: ['client@client.jp'],
    allParticipants: ['client@client.jp', 'other@example.jp'],
    maxMessages: 15,
    ...overrides,
  };
}

function sampleNotifyReq(overrides: Partial<ClientMailNotifyRequest> = {}): ClientMailNotifyRequest {
  return {
    idempotencyKey: 'client-mail-abc123',
    chatId: 'oc_1111111111111111',
    routesRevision: SAMPLE_REV,
    matchedEmails: ['client@client.jp'],
    allParticipants: ['client@client.jp'],
    markdown: '**客户来信草稿已生成**\n- 发件人：client@client.jp',
    allowRevisionDrift: false,
    ...overrides,
  };
}

describe('client-mail-gateway', () => {
  it('enforces token, Origin, Host, and strict schemas on /context and /notify', async () => {
    const dir = await makeTempDir();
    const endpointFile = join(dir, 'client-mail-dispatch.json');

    const onContext = vi.fn(async (req: ClientMailContextRequest) => ({
      chatId: req.chatId,
      label: 'Client Group',
      mode: 'auto_draft' as const,
      routesRevision: req.routesRevision,
      messages: [
        {
          senderType: 'user' as const,
          senderName: 'Owner',
          createTime: '2026-12-17T08:00:00Z',
          content: '之前已推荐 PayPay銀行',
        },
      ],
    }));

    const onNotify = vi.fn(async (req: ClientMailNotifyRequest) => ({
      status: 'sent' as const,
      chatId: req.chatId,
      messageId: 'om_sent_1',
      routesRevision: req.routesRevision,
    }));

    const server = await startClientMailDispatchServer({ endpointFile, onContext, onNotify });
    cleanups.push(() => server.close());

    expect((await stat(endpointFile)).mode & 0o077).toBe(0);
    const saved = JSON.parse(await readFile(endpointFile, 'utf8'));
    expect(saved.endpoint).toBe(server.endpoint);
    expect(saved.token).toBe(server.token);
    expect(saved.pid).toBe(process.pid);

    const post = (path: string, body: object, headers: Record<string, string> = {}) =>
      fetch(`${server.endpoint}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });

    // Auth, Origin (including empty Origin header!), Host mismatch, and unknown route checks (N17)
    expect((await post('/context', sampleContextReq())).status).toBe(401);
    expect((await post('/context', sampleContextReq(), { 'x-ui-token': 'wrong' })).status).toBe(401);
    expect(
      (await post('/context', sampleContextReq(), { 'x-ui-token': server.token, origin: 'http://localhost' })).status,
    ).toBe(403);
    expect(
      (await post('/context', sampleContextReq(), { 'x-ui-token': server.token, origin: '' })).status,
    ).toBe(403);
    const wrongPortStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const parsedUrl = new URL(`${server.endpoint}/context`);
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(parsedUrl.port),
          path: '/context',
          method: 'POST',
          headers: {
            host: '127.0.0.1:1',
            'content-type': 'application/json',
            'x-ui-token': server.token,
          },
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on('error', rejectStatus);
      req.end(JSON.stringify(sampleContextReq()));
    });
    expect(wrongPortStatus).toBe(403);
    expect((await post('/dispatch', sampleContextReq(), { 'x-ui-token': server.token })).status).toBe(404);

    // Schema validation checks (including mandatory allParticipants and subset consistency — N5)
    expect(
      (await post('/context', { ...sampleContextReq(), extra: 1 }, { 'x-ui-token': server.token })).status,
    ).toBe(400);
    const { allParticipants: _omitted, ...missingParticipants } = sampleContextReq();
    expect(
      (await post('/context', missingParticipants, { 'x-ui-token': server.token })).status,
    ).toBe(400);
    expect(
      (
        await post(
          '/notify',
          sampleNotifyReq({ matchedEmails: ['client@client.jp'], allParticipants: ['other@client.jp'] }),
          { 'x-ui-token': server.token },
        )
      ).status,
    ).toBe(400);
    expect(
      (await post('/context', sampleContextReq({ routesRevision: 'short' }), { 'x-ui-token': server.token })).status,
    ).toBe(400);
    expect(
      (await post('/notify', sampleNotifyReq({ idempotencyKey: 'bad key!' }), { 'x-ui-token': server.token })).status,
    ).toBe(400);
    expect(onContext).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();

    // Valid /context call
    const ctxRes = await post('/context', sampleContextReq(), { 'x-ui-token': server.token });
    expect(ctxRes.status).toBe(200);
    expect(await ctxRes.json()).toMatchObject({
      ok: true,
      chatId: 'oc_1111111111111111',
      mode: 'auto_draft',
      messages: [{ content: '之前已推荐 PayPay銀行' }],
    });

    // Valid /notify call
    const notifyRes = await post('/notify', sampleNotifyReq(), { 'x-ui-token': server.token });
    expect(notifyRes.status).toBe(200);
    expect(await notifyRes.json()).toMatchObject({
      ok: true,
      status: 'sent',
      chatId: 'oc_1111111111111111',
      messageId: 'om_sent_1',
    });

    // Validators & deterministic chat-bound UUID derivation
    expect(validateContextRequest(sampleContextReq()).maxMessages).toBe(15);
    expect(validateNotifyRequest(sampleNotifyReq()).idempotencyKey).toBe('client-mail-abc123');
    const uuidA1 = deriveClientMailMessageUuid('key-1', 'oc_1111111111111111');
    const uuidA2 = deriveClientMailMessageUuid('key-1', 'oc_1111111111111111');
    const uuidB = deriveClientMailMessageUuid('key-1', 'oc_2222222222222222');
    expect(uuidA1).toBe(uuidA2);
    expect(uuidA1).not.toBe(uuidB);
    expect(uuidA1).toHaveLength(40);
  });

  it('only deletes endpoint file on close when token matches', async () => {
    const dir = await makeTempDir();
    const endpointFile = join(dir, 'client-mail-dispatch.json');
    const server = await startClientMailDispatchServer({
      endpointFile,
      onContext: async (req) => ({
        chatId: req.chatId,
        label: 'A',
        mode: 'auto_draft',
        routesRevision: req.routesRevision,
        messages: [],
      }),
      onNotify: async (req) => ({
        status: 'sent',
        chatId: req.chatId,
        messageId: 'om_1',
        routesRevision: req.routesRevision,
      }),
    });

    await writeFile(endpointFile, JSON.stringify({ endpoint: 'http://127.0.0.1:1', token: 'other' }), {
      mode: 0o600,
    });
    await server.close();
    const stillThere = JSON.parse(await readFile(endpointFile, 'utf8'));
    expect(stillThere.token).toBe('other');
  });

  it('runs real production gateway authorization: paginated chat.list, status/cursor/cap rules, error classification, UTF-8 size, budget, and revocation race', async () => {
    const dir = await makeTempDir();
    await chmod(dir, 0o700);
    const routesPath = join(dir, 'client-mail-routes.json');
    const notifyPath = join(dir, 'mail-notify.json');
    const endpointFile = join(dir, 'client-mail-dispatch.json');
    await writeFile(notifyPath, JSON.stringify({ trackedAddresses: ['tax@example.co.jp'] }), { mode: 0o600 });

    await bindClientMailRoute(routesPath, {
      chatId: 'oc_1111111111111111',
      label: 'Client A',
      emails: ['a@client.jp'],
      disallowedEmails: new Set(['tax@example.co.jp']),
    });
    await bindClientMailRoute(routesPath, {
      chatId: 'oc_2222222222222222',
      label: 'Client B',
      emails: ['b@client.jp'],
      disallowedEmails: new Set(['tax@example.co.jp']),
    });
    const rev1 = loadClientMailRoutesWithRevision(routesPath, new Set(['tax@example.co.jp'])).revision;

    type ListMode =
      | 'page2_normal'
      | 'absent_exhausted'
      | 'dissolved'
      | 'dissolved_save'
      | 'missing_status'
      | 'missing_cursor'
      | 'repeated_cursor'
      | 'cap_exceeded'
      | 'rate_limit'
      | 'scope_error'
      | 'http_404_list'
      | 'code_232001_list'
      | 'revoke_midflight';
    let listMode: ListMode = 'page2_normal';
    let sendMode: 'ok' | 'payload_rejected' | 'not_in_chat' = 'ok';
    let fakeClock = 1_000_000;
    let advanceClockOnListMs = 0;

    const sendSpy = vi.fn(async () => {
      if (sendMode === 'payload_rejected') {
        return { code: 230025, data: {} };
      }
      if (sendMode === 'not_in_chat') {
        return { code: 230002, data: {} };
      }
      return { code: 0, data: { message_id: 'om_real_1' } };
    });
    const fetchSpy = vi.fn(async () => [
      {
        senderType: 'user' as const,
        senderName: `${'N'.repeat(79)}😀`,
        createdAt: '2026-12-17T08:00:00Z',
        content: `${'x'.repeat(599)}😀overflow`,
      },
    ]);

    const handlers = createClientMailGatewayHandlers({
      routesPath,
      mailNotifyConfigPath: notifyPath,
      maxChatListPages: 3,
      operationBudgetMs: 5_000,
      nowMs: () => fakeClock,
      listBotChatsPage: async (pageToken?: string): Promise<BotChatListPageResponse> => {
        if (advanceClockOnListMs > 0) {
          fakeClock += advanceClockOnListMs;
        }
        if (listMode === 'page2_normal') {
          if (!pageToken) {
            return {
              code: 0,
              data: {
                items: [{ chat_id: 'oc_9999999999999999', chat_status: 'normal' }],
                has_more: true,
                page_token: 'cursor_page_2',
              },
            };
          }
          expect(pageToken).toBe('cursor_page_2');
          return {
            code: 0,
            data: {
              items: [{ chat_id: 'oc_1111111111111111', chat_status: 'normal' }],
              has_more: false,
            },
          };
        }
        if (listMode === 'absent_exhausted') {
          return {
            code: 0,
            data: {
              items: [{ chat_id: 'oc_9999999999999999', chat_status: 'normal' }],
              has_more: false,
            },
          };
        }
        if (listMode === 'dissolved' || listMode === 'dissolved_save') {
          return {
            code: 0,
            data: {
              items: [{ chat_id: 'oc_1111111111111111', chat_status: listMode }],
              has_more: false,
            },
          };
        }
        if (listMode === 'missing_status') {
          return {
            code: 0,
            data: {
              items: [{ chat_id: 'oc_1111111111111111' }],
              has_more: false,
            },
          };
        }
        if (listMode === 'missing_cursor') {
          return { code: 0, data: { items: [], has_more: true } };
        }
        if (listMode === 'repeated_cursor') {
          return { code: 0, data: { items: [], has_more: true, page_token: 'same_cursor' } };
        }
        if (listMode === 'cap_exceeded') {
          const next = pageToken === 'c1' ? 'c2' : pageToken === 'c2' ? 'c3' : 'c1';
          return { code: 0, data: { items: [], has_more: true, page_token: next } };
        }
        if (listMode === 'rate_limit') {
          return { code: 99991400, data: {} };
        }
        if (listMode === 'scope_error') {
          const err = Object.assign(new Error('Access denied'), {
            response: { status: 400, data: { code: 99991672 } },
          });
          throw err;
        }
        if (listMode === 'http_404_list') {
          const err = Object.assign(new Error('Not Found'), {
            response: { status: 404, data: {} },
          });
          throw err;
        }
        if (listMode === 'code_232001_list') {
          return { code: 232001, data: {} };
        }
        if (listMode === 'revoke_midflight') {
          await setClientMailRouteEnabled(routesPath, 'oc_1111111111111111', false, new Set(['tax@example.co.jp']));
          return {
            code: 0,
            data: {
              items: [{ chat_id: 'oc_1111111111111111', chat_status: 'normal' }],
              has_more: false,
            },
          };
        }
        return { code: 0, data: { items: [], has_more: false } };
      },
      fetchRecentMessages: fetchSpy,
      sendMarkdownPost: sendSpy,
    });

    const server = await startClientMailDispatchServer({ endpointFile, ...handlers });
    cleanups.push(() => server.close());
    const call = (path: string, body: object) =>
      fetch(`${server.endpoint}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ui-token': server.token },
        body: JSON.stringify(body),
      });

    const ctxPayload = {
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      maxMessages: 10,
    };

    // 1. Authorized /context succeeds on page 2 and returns surrogate-safe clipped senderName & content
    const okCtx = await call('/context', ctxPayload);
    expect(okCtx.status).toBe(200);
    const okCtxJson = (await okCtx.json()) as {
      messages: Array<{ senderName: string; content: string }>;
    };
    expect(okCtxJson.messages[0]?.senderName.length).toBe(79);
    expect(okCtxJson.messages[0]?.content.length).toBe(599);

    // 2. Multi-client conflict returns 409 and never calls send/fetch
    const conflictRes = await call('/notify', {
      idempotencyKey: 'k-conflict',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp', 'b@client.jp'],
      markdown: 'hi',
      allowRevisionDrift: false,
    });
    expect(conflictRes.status).toBe(409);
    expect(sendSpy).not.toHaveBeenCalled();

    // 3. UTF-8 serialized byte limit rejects 11,000 CJK chars (33KB > 28KB) with 400 markdown_too_long!
    const hugeCjk = '漢'.repeat(11_000);
    expect(measureSerializedMessageCreateBytes('oc_1111111111111111', hugeCjk)).toBeGreaterThan(28_000);
    const hugeRes = await call('/notify', {
      idempotencyKey: 'k-huge-cjk',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      markdown: hugeCjk,
      allowRevisionDrift: false,
    });
    expect(hugeRes.status).toBe(400);
    expect(sendSpy).not.toHaveBeenCalled();

    // 4. Exhausted absence, dissolved, and dissolved_save ALL return 403 permanent unauthorized
    for (const mode of ['absent_exhausted', 'dissolved', 'dissolved_save'] as const) {
      listMode = mode;
      expect((await call('/context', ctxPayload)).status).toBe(403);
    }

    // 5. Missing status, malformed/repeated cursor, cap exceeded, rate limit, scope error, HTTP 404, 232001 ALL return 502!
    for (const mode of [
      'missing_status',
      'missing_cursor',
      'repeated_cursor',
      'cap_exceeded',
      'rate_limit',
      'scope_error',
      'http_404_list',
      'code_232001_list',
    ] as const) {
      listMode = mode;
      const res = await call('/context', ctxPayload);
      expect(res.status, `mode=${mode} must return retryable 502`).toBe(502);
    }

    // 6. /notify payload rejection (230025) returns 422 distinct from 502; 230002 returns 403
    listMode = 'page2_normal';
    sendMode = 'payload_rejected';
    const rejRes = await call('/notify', {
      idempotencyKey: 'k-rej',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      markdown: 'hi',
      allowRevisionDrift: false,
    });
    expect(rejRes.status).toBe(422);

    sendMode = 'not_in_chat';
    const unauthSendRes = await call('/notify', {
      idempotencyKey: 'k-unauth-send',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      markdown: 'hi',
      allowRevisionDrift: false,
    });
    expect(unauthSendRes.status).toBe(403);

    // 7. Operation budget timeout BEFORE sendMarkdownPost aborts with 504 and does NOT call sendSpy!
    sendSpy.mockClear();
    sendMode = 'ok';
    advanceClockOnListMs = 6_000;
    const timeoutRes = await call('/notify', {
      idempotencyKey: 'k-budget',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      markdown: 'hi',
      allowRevisionDrift: false,
    });
    expect(timeoutRes.status).toBe(504);
    expect(sendSpy).not.toHaveBeenCalled();
    advanceClockOnListMs = 0;

    // 8. Async revocation during await listBotChatsPage blocks send with 403 and ZERO sendCalls
    listMode = 'revoke_midflight';
    const raceRes = await call('/notify', {
      idempotencyKey: 'k-race',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      markdown: 'hi',
      allowRevisionDrift: true,
    });
    expect(raceRes.status).toBe(403);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('enforces strict fetchChatContext(..., { throwOnError: true }) against malformed responses and bad timestamps', async () => {
    const makeChannel = (listResult: unknown) =>
      ({
        botIdentity: { openId: 'ou_bot', name: 'Bot' },
        rawClient: {
          im: {
            v1: {
              message: {
                list: vi.fn(async () => listResult),
              },
            },
          },
        },
      }) as unknown as LarkChannel;

    // Valid empty group
    const emptyRes = await fetchChatContext(
      makeChannel({ code: 0, data: { items: [], has_more: false } }),
      'oc_1111111111111111',
      { maxMessages: 5, throwOnError: true },
    );
    expect(emptyRes).toEqual([]);

    // Valid text message
    const validRes = await fetchChatContext(
      makeChannel({
        code: 0,
        data: {
          has_more: false,
          items: [
            {
              message_id: 'om_1',
              msg_type: 'text',
              create_time: '1765958400000',
              sender: { id: 'ou_u1', sender_type: 'user' },
              body: { content: JSON.stringify({ text: 'PayPay銀行で進めます' }) },
            },
          ],
        },
      }),
      'oc_1111111111111111',
      { maxMessages: 5, throwOnError: true },
    );
    expect(validRes).toHaveLength(1);
    expect(validRes[0]?.content).toContain('PayPay銀行');

    // Malformed `{ code: 0 }` without data MUST throw in throwOnError mode
    await expect(
      fetchChatContext(makeChannel({ code: 0 }), 'oc_1111111111111111', {
        maxMessages: 5,
        throwOnError: true,
      }),
    ).rejects.toThrow();

    // Nonzero API code MUST throw
    await expect(
      fetchChatContext(makeChannel({ code: 99991400, data: {} }), 'oc_1111111111111111', {
        maxMessages: 5,
        throwOnError: true,
      }),
    ).rejects.toThrow();

    // Malformed create_time MUST throw instead of silently dropping message
    await expect(
      fetchChatContext(
        makeChannel({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_bad_ts',
                msg_type: 'text',
                create_time: 'not-a-timestamp',
                sender: { id: 'ou_u1', sender_type: 'user' },
                body: { content: JSON.stringify({ text: 'hello' }) },
              },
            ],
          },
        }),
        'oc_1111111111111111',
        { maxMessages: 5, throwOnError: true },
      ),
    ).rejects.toThrow();
  });
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'client-mail-gateway-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
