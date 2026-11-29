import { Readable } from 'node:stream';
import { LarkChannel, type LarkChannelOptions } from '@larksuite/channel';
import { defaultHttpInstance, WSClient, type EventDispatcher, type HttpInstance } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, runtimeProfileConfig } from '../../../src/config/profile-store';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { createTmpProfile } from '../../helpers/tmp-profile';

const fixture = vi.hoisted(() => ({ http: undefined as HttpInstance | undefined }));
vi.mock('@larksuite/channel', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...sdk,
    createLarkChannel(opts: LarkChannelOptions) {
      if (!fixture.http) throw new Error('Missing test REST adapter');
      return sdk.createLarkChannel({ ...opts, httpInstance: fixture.http });
    },
  };
});

it.each(['ready', 'first handshake fails'] as const)('preserves parallel runs and queued input on reconnect: %s', async (recovery) => {
  const tmp = await createTmpProfile();
  let bridge: BridgeChannel | undefined;
  // Drive the actual channel SDK watchdog and dispatcher, without Feishu
  // credentials or a connection to its servers.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
  try {
    let receipts = 0;
    const reply = vi.fn((_origin: string, _data: unknown) => ({
      code: 0, data: { message_id: `om_receipt_${++receipts}` },
    }));
    const http = defaultHttpInstance.create({ adapter: async (config) => {
      const path = new URL(config.url!).pathname;
      const origin = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(path)?.[1];
      let data: unknown;
      if (origin && config.method === 'post') data = reply(origin, JSON.parse(config.data));
      else if (path === '/open-apis/bot/v3/info') data = { code: 0, bot: { open_id: 'ou_ws_fixture_bot', app_name: 'Test Bridge' } };
      else if (path === '/open-apis/auth/v3/tenant_access_token/internal') data = { code: 0, tenant_access_token: 'fixture', expire: 7_200 };
      else if (path === '/open-apis/im/v1/messages' && config.method === 'get') data = { code: 0, data: { items: [] } };
      else throw new Error('Unexpected SDK REST request in reconnect test');
      return { status: 200, statusText: 'OK', data, config, headers: {} };
    } });
    http.interceptors.response.use(response => response.data);
    // Match the SDK's body-only HTTP contract after the Axios interceptor.
    fixture.http = http as unknown as HttpInstance;
    const sockets: { client: WSClient; dispatcher: EventDispatcher }[] = [];
    let failedSocket: WSClient | undefined;
    let stalled = false;
    vi.spyOn(WSClient.prototype, 'start').mockImplementation(async function (this: WSClient, { eventDispatcher }) {
      sockets.push({ client: this, dispatcher: eventDispatcher });
      // Resolve the handshake through the same callbacks as a real WSClient.
      const callbacks = this as unknown as { onReady(): void; onError(error: Error): void };
      if (recovery === 'first handshake fails' && sockets.length === 2) {
        failedSocket = this;
        callbacks.onError(new Error('Synthetic handshake failure'));
      } else {
        callbacks.onReady();
      }
    });
    const close = vi.spyOn(WSClient.prototype, 'close').mockImplementation(() => {});
    vi.spyOn(WSClient.prototype, 'getConnectionStatus').mockImplementation(function (this: WSClient) {
      if (this === failedSocket) return { state: 'failed', reconnectAttempts: 0 };
      return stalled && this === sockets[0]?.client
        ? { state: 'reconnecting', reconnectAttempts: 1 }
        : { state: 'connected', reconnectAttempts: 0 };
    });
    vi.spyOn(LarkChannel.prototype, 'getAppInfo').mockResolvedValue({ ownerId: 'ou_ws_fixture' });
    vi.spyOn(LarkChannel.prototype, 'listChats').mockResolvedValue([]);
    vi.spyOn(LarkChannel.prototype, 'getChatMode').mockResolvedValue('topic');
    vi.spyOn(LarkChannel.prototype, 'addReaction').mockResolvedValue('reaction_fixture');
    vi.spyOn(LarkChannel.prototype, 'removeReaction').mockResolvedValue(undefined);
    const disconnect = vi.spyOn(LarkChannel.prototype, 'disconnect');
    const restart = vi.fn(async () => { await bridge?.disconnect(); });

    const paths = resolveAppPaths({ rootDir: tmp.root, profile: 'claude' });
    const profile = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_ws_fixture', secret: 'not-a-real-secret', tenant: 'lark' } },
      access: { allowedChats: ['oc_ws_fixture'], requireMentionInGroup: false },
      preferences: { messageReply: 'text', messageReplyMigrated: true, cotMessages: 'off' },
    });
    profile.workspaces.default = tmp.workspace;
    const cfg = runtimeProfileConfig(createRootConfig(paths.profile, profile), paths.profile);
    const controls: Controls = {
      cfg, profile: paths.profile, profileConfig: profile, configPath: paths.configFile,
      processId: 'synthetic', ownerRefreshState: 'ok', refreshOwner: async () => {},
      restart, exit: async () => {},
    };
    const { agent, runs } = heldAgent();
    bridge = await startChannel({ cfg, controls, agent, sessions: new SessionStore(paths.sessionsFile),
      workspaces: new WorkspaceStore(paths.workspacesFile) });
    const prefix = recovery === 'ready' ? 'om_ready' : 'om_retry';
    const [first, second, queued] = [`${prefix}_first`, `${prefix}_second`, `${prefix}_queued`] as const;
    const receive = (connection: number, id: string, topic: string, text: string) => sockets[connection]!.dispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', event_id: id },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_ws_fixture' } },
        message: { chat_id: 'oc_ws_fixture', chat_type: 'group', thread_id: topic,
          message_id: id, create_time: String(Date.now()), message_type: 'text', content: JSON.stringify({ text }) },
      },
    }, { needCheck: false });
    const awaitRunCount = (n: number) => vi.waitFor(() => expect(runs).toHaveLength(n), { timeout: 3_000 });
    const awaitReply = async (origin: string, content: string) => {
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith(origin, expect.objectContaining({
        content: expect.stringContaining(content), reply_in_thread: true,
      })), { timeout: 3_000 });
    };

    await receive(0, first, 'omt_first', 'Start first');
    await awaitRunCount(1);
    await receive(0, second, 'omt_second', 'Start second');
    await awaitRunCount(2);
    await receive(0, queued, 'omt_first', 'Queue third');
    expect(runs).toHaveLength(2);

    stalled = true;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(restart).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(close.mock.calls).toEqual([[{ force: true }]]);
    expect(sockets).toHaveLength(2);
    if (failedSocket) {
      expect(bridge.channel.getConnectionStatus()?.state).toBe('failed');
      await vi.advanceTimersByTimeAsync(45_000);
      expect(close.mock.calls).toEqual([[{ force: true }], [{ force: true }]]);
      expect(sockets).toHaveLength(3);
    }
    expect(bridge.channel.getConnectionStatus()?.state).toBe('connected');
    expect(sockets.at(-1)!.dispatcher).toBe(sockets[0]!.dispatcher);
    // Delivery replay on the new socket must still use the same dedup state.
    await receive(sockets.length - 1, queued, 'omt_first', 'Queue third');
    expect(runs).toHaveLength(2);
    expect(runs.every(run => !run.stopped)).toBe(true);
    expect(reply).not.toHaveBeenCalled();

    runs[0]!.complete('First answer');
    runs[1]!.complete('Second answer');
    await awaitReply(first, 'First answer');
    await awaitReply(second, 'Second answer');
    await awaitRunCount(3);
    expect(runs[2]!.opts.prompt.match(/Queue third/g)).toHaveLength(1);
    runs[2]!.complete('Queued answer');
    await awaitReply(queued, 'Queued answer');
  } finally {
    try { await bridge?.disconnect(); }
    finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      fixture.http = undefined;
      await tmp.cleanup();
    }
  }
}, 12_000);

function heldAgent() {
  const runs: (AgentRun & { opts: AgentRunOptions; stopped: boolean; complete(answer: string): void })[] = [];
  const agent: AgentAdapter = {
    id: 'claude', displayName: 'Test Agent', isAvailable: async () => true,
    run(opts) {
      const events = new Readable({ objectMode: true, read() {} });
      const run = {
        opts, runId: opts.runId, stopped: false, events, waitForExit: async () => true,
        async stop() { run.stopped = true; events.push(null); },
        complete(content: string) {
          events.push({ type: 'text', delta: content });
          events.push({ type: 'done', terminationReason: 'normal' });
          events.push(null);
        },
      };
      runs.push(run);
      return run;
    },
  };
  return { agent, runs };
}
