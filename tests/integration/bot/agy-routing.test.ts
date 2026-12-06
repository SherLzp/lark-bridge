import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../../../src/agent/agy';
import { AgyImageError } from '../../../src/agent/agy-images';
import { CodexAppServerAdapter } from '../../../src/agent/codex/app-server';
import { buildAgentPrompt } from '../../../src/agent/prompt';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig, type RootConfig } from '../../../src/config/profile-schema';
import { runtimeProfileConfig } from '../../../src/config/profile-store';
import { SessionCatalog } from '../../../src/session/catalog';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';
import { createTmpProfile } from '../../helpers/tmp-profile';

type HandlerMap = { message(msg: NormalizedMessage): Promise<void> | void };
const mock = vi.hoisted(() => ({ channel: undefined as unknown }));
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel: () => mock.channel,
}));
import { startChannel } from '../../../src/bot/channel';

const CHAT = 'oc_agy_test';
const ADMIN = 'ou_agy_admin';
const TOPIC = 'omt_test_topic';
const AGY_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5'];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describe('native AGY model switch in the IM bridge', () => {
  it('hands off scoped text in both directions, does not give a non-admin control, and resets only this topic', async () => {
    const codex = fakeCodex([
      [nativeCodex('thread-gpt'), final('Codex decision'), done],
      [nativeCodex('thread-gpt'), final('Back on Codex'), done],
    ]);
    const agent = new FakeAgentAdapter({ id: 'agy', events: [
      [{ type: 'system', sessionId: 'native-agy' }, final('AGY checkpoint'), done],
      [{ type: 'system', sessionId: 'native-agy' }, final('AGY reply two'), done],
    ] });
    const h = await harness({ codex, agent });
    await h.turn('Start this topic', 'Codex decision');
    const original = h.bound('codex');

    await h.command('/model claude-opus-5-5 low', '原生 AGY');
    await h.command('not an admin request', '只有机器人所有者和管理员', { senderId: 'ou_guest' });
    expect(agent.runOptions).toHaveLength(0);

    await h.turn('Continue the decision', 'AGY checkpoint');
    expect(agent.runOptions[0]).toMatchObject({ cwd: h.workspace, model: 'claude-opus-5-5', reasoningEffort: 'low' });
    expect(agent.runOptions[0]?.threadId).toBeUndefined();
    expect(agent.runOptions[0]?.prompt).toContain('prior topic decision');
    expect(agent.runOptions[0]?.prompt).not.toMatch(/NEVER-TRANSFER|adjacent topic|file_key/);
    expect(h.bound('agy')?.sessionId).toBe('native-agy');

    await h.turn('Continue on AGY', 'AGY reply two');
    expect(agent.runOptions[1]).toMatchObject({ cwd: h.workspace, sessionId: 'native-agy' });
    expect(agent.runOptions[1]?.prompt).not.toContain('prior topic decision');

    await h.command('/model gpt-fixture', 'gpt-fixture');
    await h.turn('What did AGY finish?', 'Back on Codex');
    expect(codex.runOptions[1]).toMatchObject({ threadId: 'thread-gpt', model: 'gpt-fixture' });
    expect(codex.runOptions[1]?.sessionId).toBeUndefined();
    expect(codex.runOptions[1]?.prompt).toContain('AGY checkpoint');
    expect(codex.runOptions[1]?.prompt).toContain('AGY reply two');

    expect(original).toBeTruthy();
    h.catalog.upsertActive({ ...original!, scopeId: CHAT + ':neighbor', threadId: 'untouched' });
    await h.command('/new', '已开始新会话');
    expect(h.bound('agy')).toBeUndefined();
    expect(h.bound('codex')).toBeUndefined();
    expect(h.catalog.entries().find(e => e.threadId === 'untouched')?.status).toBe('active');
  });

  it('does not steer a new AGY turn into a running Codex thread or replay already queued input', async () => {
    const steer = vi.fn(async () => false);
    const codex = fakeCodex([[nativeCodex('thread-running'), final('Codex running')]], { holdOpen: true, steer });
    const agent = new FakeAgentAdapter({ id: 'agy', events: [
      [{ type: 'system', sessionId: 'native-agy' }, final('Intentional AGY input'), done],
    ] });
    const h = await harness({ codex, agent });
    const first = await h.message('Keep working in Codex');
    await vi.waitFor(() => expect(codex.runs).toHaveLength(1), { timeout: 2_000 });
    const queued = await h.message('Already queued for Codex');

    await h.command('/model gemini-4-neon', '原生 AGY');
    const newMessage = await h.message('Not a steer command');
    expect(steer).toHaveBeenCalledTimes(1);
    expect(agent.runOptions).toHaveLength(0);
    expect(codex.runs[0]?.stopped).toBe(false);
    codex.runs[0]?.complete();
    await h.waitForReply(first, '🏁 Over');
    await h.waitForReply(newMessage, '这批消息未发送给新执行器');
    expect(agent.runOptions).toHaveLength(0);
    expect(queued).not.toBe(newMessage);

    await h.turn('Resent for AGY', 'Intentional AGY input');
    expect(agent.runOptions[0]?.prompt).not.toContain('Already queued for Codex');
  });

  it('routes current images to AGY and keeps ordinary file sources lazy', async () => {
    const agent = new FakeAgentAdapter({ id: 'agy', events: [
      [{ type: 'system', sessionId: 'native-agy' }, final('Image and file received'), done],
    ] });
    const h = await harness({ codex: fakeCodex([]), agent });
    await h.command('/model gemini-4-neon', '原生 AGY');
    const picture = await h.message('', ADMIN, [{ type: 'image', fileKey: 'img_fixture' }]);
    const id = await h.message('Inspect this image and the attached file', ADMIN, [
      { type: 'file', fileKey: 'file_fixture', fileName: 'fixture.txt' },
    ]);
    await h.waitForReply(id, 'Image and file received');
    expect(h.downloadResourceToFile).toHaveBeenCalledTimes(1);
    expect(h.downloadResourceToFile).toHaveBeenCalledWith(picture, 'img_fixture', 'image', expect.any(String));
    expect(agent.runOptions[0]?.images).toEqual([expect.stringMatching(/\/media\/[0-9a-f]{64}\.png$/)]);
    expect(agent.runOptions[0]?.prompt).toContain('"storage":"lark-message"');
    expect(agent.runOptions[0]?.prompt).toContain('"sourceFileKey":"file_fixture"');
    expect(agent.runOptions[0]?.prompt).toContain('im +messages-resources-download');
  });

  it('rejects unreadable pictures instead of silently running AGY with text only', async () => {
    const agent = new FakeAgentAdapter({ id: 'agy' });
    const h = await harness({ codex: fakeCodex([]), agent });
    h.downloadResourceToFile.mockRejectedValueOnce(new Error('fixture transfer failed'));
    await h.command('/model gemini-4-neon', '原生 AGY');
    const id = await h.message('Inspect this image', ADMIN, [{ type: 'image', fileKey: 'img_fixture' }]);
    await h.waitForReply(id, '图片未能读取');
    expect(agent.runOptions).toHaveLength(0);
  });

  it('does not send a blocked Codex history to another provider', async () => {
    const codex = fakeCodex([[nativeCodex('thread-gpt'), final('Codex first'), done]]);
    const agent = new FakeAgentAdapter({ id: 'agy' });
    const h = await harness({ codex, agent, blocked: true });
    await h.turn('First turn', 'Codex first');
    await h.command('/model gemini-4-neon', '原生 AGY');
    await h.command('Continue', '没有把历史交给 AGY', { wait: true });
    expect(agent.runOptions).toHaveLength(0);
    expect(h.bound('codex')?.threadId).toBe('thread-gpt');
    expect(h.bound('agy')).toBeUndefined();
  });

  it('receives AGY follow-ups while waiting for a checkpoint and hands them off in order', async () => {
    const releases: Array<() => void> = [];
    const receipts: boolean[] = [];
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[], allowed?: () => boolean) => {
      await new Promise<void>(resolve => releases.push(resolve));
      const ok = allowed?.() === true;
      receipts.push(ok);
      return ok;
    });
    const agent = new FakeAgentAdapter({ id: 'agy', holdOpen: true, followUpMode: 'continue', steer,
      events: [[{ type: 'system', sessionId: 'native-agy' }, final('Updated answer')]] });
    const h = await harness({ codex: fakeCodex([]), agent });
    await h.command('/model gemini-4-neon', '原生 AGY');
    const first = await h.message('Continue working');
    await vi.waitFor(() => expect(agent.runs).toHaveLength(1), { timeout: 2_000 });
    try {
      await h.message('First supplementary instruction');
      await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
      await h.message('Second supplementary instruction');
      expect(steer).toHaveBeenCalledTimes(1);
      releases[0]!();
      await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
      expect(steer.mock.calls.map(call => call[0])).toEqual([
        expect.stringContaining('First supplementary instruction'),
        expect.stringContaining('Second supplementary instruction'),
      ]);
      releases[1]!();
      await vi.waitFor(() => expect(receipts).toEqual([true, true]));
    } finally {
      releases.forEach(resolve => resolve());
      agent.runs[0]?.complete();
    }
    await h.waitForReply(first, 'Updated answer');
    expect(agent.runs).toHaveLength(1);
  });

  it('replies to a rejected live image supplement without retrying it as a queued run', async () => {
    const steer = vi.fn(async () => { throw new AgyImageError('agy_image_unavailable', '图片缓存不可用，请重新发送。'); });
    const agent = new FakeAgentAdapter({ id: 'agy', holdOpen: true, followUpMode: 'continue', steer,
      events: [[{ type: 'system', sessionId: 'native-agy' }, final('Original run finished')]] });
    const h = await harness({ codex: fakeCodex([]), agent });
    await h.command('/model gemini-4-neon', '原生 AGY');
    const initial = await h.message('Continue working');
    await vi.waitFor(() => expect(agent.runs).toHaveLength(1), { timeout: 2_000 });
    try {
      const supplement = await h.message('Inspect this while working', ADMIN, [{ type: 'image', fileKey: 'img_fixture' }]);
      await h.waitForReply(supplement, '图片缓存不可用');
      expect(h.lastReply()).toContain('未排队');
    } finally {
      agent.runs[0]?.complete();
    }
    await h.waitForReply(initial, 'Original run finished');
    // Give the existing in-memory flush scheduler a chance to expose a replay.
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(agent.runOptions).toHaveLength(1);
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it('never replaces native bindings or falls back when AGY fails', async () => {
    const codex = fakeCodex([[nativeCodex('thread-gpt'), final('Codex first'), done]]);
    const agent = new FakeAgentAdapter({ id: 'agy', events: [
      [{ type: 'error', message: 'AGY failed', terminationReason: 'failed' }],
    ] });
    const h = await harness({ codex, agent });
    await h.turn('First turn', 'Codex first');
    await h.command('/model gemini-4-neon', '原生 AGY');
    await h.command('Continue', 'AGY failed', { wait: true });
    expect(codex.runOptions).toHaveLength(1);
    expect(agent.runOptions).toHaveLength(1);
    expect(h.bound('agy')).toBeUndefined();
    expect(h.bound('codex')?.threadId).toBe('thread-gpt');
  });

  it.each([
    ['agy_upstream_http_error', 'AGY returned HTTP 404', 'HTTP 404'],
    ['agy_executor_error', 'AGY 执行器内部报错，这轮没有完成。没有自动重跑，也没有切换模型。', '执行器内部报错'],
    ['agy_model_key_error', 'AGY 模型映射瞬时失效且恢复未成功，这轮没有完成。没有自动重跑，也没有切换模型。', '模型映射瞬时失效'],
  ] as const)('sends an AGY %s failure without a completion marker and keeps the existing session', async (code, message, needle) => {
    const agent = new FakeAgentAdapter({ id: 'agy', events: [
      [{ type: 'system', sessionId: 'native-agy' }, final('Verified checkpoint'), done],
      [{ type: 'error', code, terminationReason: 'failed', message }],
      [{ type: 'system', sessionId: 'native-agy' }, final('Continued from the checkpoint'), done],
    ] });
    const codex = fakeCodex([]);
    const h = await harness({ codex, agent });
    await h.command('/model gemini-4-carbon', '原生 AGY');
    await h.turn('Create a checkpoint', 'Verified checkpoint');
    const checkpoint = h.bound('agy');
    await h.command('Extend the work', needle, { wait: true });
    expect(h.lastReply()).not.toContain('🏁 Over');
    expect(h.bound('agy')).toEqual(checkpoint);
    await h.turn('Continue from the checkpoint', 'Continued from the checkpoint');
    expect(agent.runOptions).toHaveLength(3);
    expect(agent.runOptions[2]).toMatchObject({ sessionId: 'native-agy', model: 'gemini-4-carbon' });
    expect(codex.runOptions).toHaveLength(0);
  });

  // Opt in to billed native inference. Only Lark transport is simulated; no
  // history, configuration files or users from the running service are used.
  it.runIf(process.env.BRIDGE_TEST_NATIVE_AGENTS === '1')('switches real Codex → native Gemini and Opus models → real Codex', async () => {
    const h = await harness({ native: true });
    const initial = 'cedar-' + randomUUID().slice(0, 8);
    const later = 'elm-' + randomUUID().slice(0, 8);
    await h.command('/model', 'gemini-4-carbon');
    for (const id of AGY_MODELS) expect(h.lastReply()).toContain(id);
    await h.command('/usage', 'Gemini 周额度');
    expect(h.lastReply()).toMatch(/Codex[^\n]*\n- Codex.*剩余 \d+%/);
    expect(h.lastReply()).not.toContain('查询失败');

    await h.turn('Only for this test: remember code ' + initial + '. No tools. Reply SAVED.', 'SAVED');
    const codexId = h.bound('codex')?.threadId;
    expect(codexId).toBeTruthy();

    await h.command('/model gemini-4-hydrogen low', '原生 AGY');
    await h.turn('What is the earlier cedar code? Do not use tools. Also remember this new code: ' + later + '.', initial);
    const agyId = h.bound('agy')?.sessionId;
    expect(agyId).toBeTruthy();
    expect(agyId).not.toBe(codexId);

    for (const model of AGY_MODELS.slice(1)) {
      await h.command('/model ' + model + ' low', '原生 AGY');
      await h.turn('What was the elm code from earlier? Reply with only the code, no tools.', later);
      expect(h.bound('agy')?.sessionId).toBe(agyId);
    }

    const catalog = await h.codex.listModels!(h.workspace);
    const gpt = catalog.models.find(model => model.model === catalog.defaultModel && model.model.startsWith('gpt-'))
      ?? catalog.models.find(model => model.model.startsWith('gpt-'));
    expect(gpt).toBeTruthy();
    await h.command('/model ' + gpt!.model, gpt!.model);
    await h.turn('What is the elm code I supplied in the AGY part? Reply with only that code, no tools.', later);
    expect(h.bound('codex')?.threadId).toBe(codexId);
    await h.command('/new', '已开始新会话');
    expect(h.bound('codex')).toBeUndefined();
    expect(h.bound('agy')).toBeUndefined();
  }, 240_000);
});

const nativeCodex = (threadId: string): AgentEvent => ({ type: 'system', threadId });
const final = (content: string): AgentEvent => ({ type: 'final_text', content });
const done: AgentEvent = { type: 'done', terminationReason: 'normal' };

function fakeCodex(events: AgentEvent[][], options?: { holdOpen: boolean; steer: () => Promise<boolean> }) {
  return Object.assign(new FakeAgentAdapter({ id: 'codex', events, ...options }), {
    listModels: async () => ({
      models: [{ model: 'gpt-fixture', modelProvider: 'openai', defaultEffort: 'high', efforts: ['high'] }],
      providers: ['openai'], defaultModel: 'gpt-fixture',
    }),
  });
}

async function harness(opts: {
  native?: boolean; blocked?: boolean; codex?: AgentAdapter; agent?: AgentAdapter;
}) {
  const tmp = await createTmpProfile('bridge-native-model-routing-');
  cleanups.push(tmp.cleanup);
  const paths = resolveAppPaths({ rootDir: tmp.root, profile: 'codex' });
  const binary = opts.native ? 'codex' : await fakeHistoryBinary(tmp.workspace, opts.blocked);
  const profile = createDefaultProfileConfig({
    agentKind: 'codex', codex: { binaryPath: binary, inheritCodexHome: true },
    accounts: { app: { id: 'cli_synthetic', secret: 'not-a-real-app', tenant: 'lark' } },
    access: { admins: [ADMIN], allowedChats: [CHAT], requireMentionInGroup: false },
  });
  profile.workspaces.default = tmp.workspace;
  profile.preferences = { messageReply: 'text', cotMessages: 'off' };
  const root: RootConfig = { schemaVersion: 2, activeProfile: 'codex', preferences: {}, profiles: { codex: profile } };
  await writeFile(paths.configFile, JSON.stringify(root), { mode: 0o600 });
  const cfg = runtimeProfileConfig(root, 'codex');
  const controls: Controls = {
    cfg, profile: 'codex', profileConfig: profile, configPath: paths.configFile, processId: 'synthetic',
    ownerRefreshState: 'ok', async refreshOwner() {}, async restart() {}, async exit() {},
  };
  const catalog = new SessionCatalog(join(tmp.profile, 'catalog.json'));
  const sessions = new SessionStore(paths.sessionsFile);
  const workspaces = new WorkspaceStore(paths.workspacesFile);
  cleanups.push(async () => { await Promise.all([catalog.flush(), sessions.flush(), workspaces.flush()]); });
  const codex = opts.codex ?? new CodexAppServerAdapter({
    binary, profileStateDir: paths.profileDir, inheritCodexHome: true, reasoningSummary: 'none',
  });
  if (!opts.native) vi.spyOn(agy, 'listAgyModels').mockResolvedValue(AGY_MODELS.map(model => ({
    model, modelProvider: 'agy', defaultEffort: 'high', efforts: ['low', 'high'],
  })));
  const handlers = {} as HandlerMap;
  const base = createFakeChannel();
  const downloadResourceToFile = vi.fn(async (_message: string, _key: string, _type: string, path: string) => {
    await writeFile(path, 'synthetic');
    return { contentType: 'image/png' };
  });
  const channel = {
    ...base,
    downloadResourceToFile,
    rawClient: { ...base.rawClient, im: { v1: { message: {
      ...base.rawClient.im.v1.message, list: async () => ({ data: { items: [] } }),
    } } } },
    botIdentity: { openId: 'ou_synthetic_bot', name: 'Test Bridge' },
    on(value: HandlerMap) { Object.assign(handlers, value); },
    async connect() {}, async disconnect() {}, async listChats() { return []; },
    async getChatMode() { return 'topic'; },
    async addReaction() { return { reactionId: 'reaction_test' }; }, async removeReaction() {},
    getConnectionStatus() { return { state: 'connected', reconnectAttempts: 0 }; },
  };
  mock.channel = channel;
  const bridge = await startChannel({ cfg, controls, agent: codex, agyAgent: opts.agent,
    sessions, sessionCatalog: catalog, workspaces, appPaths: paths });
  cleanups.push(() => bridge.disconnect());
  let number = 0;
  const receipt = (id: string) => channel.sent.filter(row => (row.options as { replyTo?: string })?.replyTo === id)
    .map(row => (row.content as { markdown?: string }).markdown ?? '').join('\n');
  const message = async (content: string, senderId = ADMIN, resources: NormalizedMessage['resources'] = []) => {
    const id = 'om_fixture_' + (++number);
    await handlers.message({ chatId: CHAT, chatType: 'group', threadId: TOPIC,
      messageId: id, senderId, content, rawContentType: 'text', mentionedBot: true, mentionAll: false,
      createTime: Date.now(), resources, mentions: [],
      raw: { sender: { sender_type: 'user' } },
    } as NormalizedMessage);
    return id;
  };
  const waitForReply = async (id: string, expected: string) => {
    await vi.waitFor(() => expect(receipt(id)).toContain(expected), { timeout: opts.native ? 40_000 : 4_000, interval: 50 });
  };
  return {
    catalog, codex, workspace: tmp.workspace, message, waitForReply, downloadResourceToFile,
    bound: (agentId: 'codex' | 'agy') => catalog.entries().find(e =>
      e.agentId === agentId && e.status === 'active' && e.scopeId === CHAT + ':' + TOPIC),
    lastReply: () => receipt('om_fixture_' + number),
    command: async (content: string, expected: string, meta?: { senderId?: string; wait?: boolean }) => {
      const id = await message(content, meta?.senderId);
      if (meta?.wait) await waitForReply(id, expected);
      else expect(receipt(id)).toContain(expected);
    },
    turn: async (content: string, expected: string) => {
      const id = await message(content);
      await waitForReply(id, expected);
      await waitForReply(id, '🏁 Over');
    },
  };
}

async function fakeHistoryBinary(cwd: string, blocked = false): Promise<string> {
  const binary = join(cwd, 'fake-native-history.cjs');
  const prior = (threadId: string, text: string) => ({
    type: 'userMessage', content: [{ type: 'text', text: buildAgentPrompt({
      context: { chatId: CHAT, chatType: 'group', threadId, senderId: ADMIN, source: 'im' },
      userInput: text, instructions: ['NEVER-TRANSFER'],
      attachments: [{ kind: 'file', path: '/tmp/file_key' }],
    }) }],
  });
  const turns = [
    { id: 'turn-neighbor', status: 'completed', error: null, items: [
      prior('neighbor', 'adjacent topic'), { type: 'agentMessage', phase: 'final_answer', text: 'adjacent topic' },
    ] },
    { id: 'turn-home', status: 'completed', error: null, items: [
      prior(TOPIC, 'prior topic decision'), { type: 'agentMessage', phase: 'final_answer', text: 'Decision recorded.' },
    ] },
    ...(blocked ? [{ id: 'turn-blocked', status: 'failed', error: { code: 'misalignment_policy_violation' }, items: [] }] : []),
  ];
  await writeFile(binary, `#!/usr/bin/env node
const {createInterface}=require('node:readline');
createInterface({input:process.stdin}).on('line', line => {
 const {id,method,params}=JSON.parse(line);
 if (typeof id !== 'number') return;
 let result = {};
 if (method === 'thread/read') result={ thread:{id:params.threadId, cwd:${JSON.stringify(cwd)}} };
 if (method === 'thread/turns/list') result={ data:${JSON.stringify(turns)}, nextCursor:null };
 console.log(JSON.stringify({id,result}));
});
`);
  await chmod(binary, 0o700);
  return binary;
}
