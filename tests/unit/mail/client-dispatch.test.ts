import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createClientMailGatewayHandlers,
  deriveClientMailMessageUuid,
  startClientMailDispatchServer,
  validateContextRequest,
  validateNotifyRequest,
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

  it('runs real production gateway authorization: isInChat, async revocation race, conflict, rate-limit 502, and surrogate-safe context', async () => {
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

    let botInChatMode: 'in' | 'out' | 'rate_limit' | 'revoke_midflight' = 'in';
    const sendSpy = vi.fn(async () => ({ code: 0, data: { message_id: 'om_real_1' } }));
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
      isBotInChat: async (chatId) => {
        if (botInChatMode === 'out') {
          return { code: 0, data: { is_in_chat: false } };
        }
        if (botInChatMode === 'rate_limit') {
          return { code: 99991400, data: {} };
        }
        if (botInChatMode === 'revoke_midflight') {
          await setClientMailRouteEnabled(routesPath, chatId, false, new Set(['tax@example.co.jp']));
          return { code: 0, data: { is_in_chat: true } };
        }
        return { code: 0, data: { is_in_chat: true } };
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

    // 1. Authorized /context returns surrogate-safe clipped senderName and content (N14)
    const okCtx = await call('/context', {
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      maxMessages: 10,
    });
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

    // 3. Bot removed from group (is_in_chat: false) returns 403 permanent unauthorized (N2)
    botInChatMode = 'out';
    const outRes = await call('/context', {
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      maxMessages: 10,
    });
    expect(outRes.status).toBe(403);

    // 4. Feishu rate-limit (99991400) returns 502 retryable, NOT permanent 403 (N2)
    botInChatMode = 'rate_limit';
    const rlRes = await call('/notify', {
      idempotencyKey: 'k-rl',
      chatId: 'oc_1111111111111111',
      routesRevision: rev1,
      matchedEmails: ['a@client.jp'],
      allParticipants: ['a@client.jp'],
      markdown: 'hi',
      allowRevisionDrift: false,
    });
    expect(rlRes.status).toBe(502);
    expect(sendSpy).not.toHaveBeenCalled();

    // 5. Async revocation during await isInChat blocks send with 403/409 and ZERO sendCalls (N3)
    botInChatMode = 'revoke_midflight';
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
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'client-mail-gateway-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
