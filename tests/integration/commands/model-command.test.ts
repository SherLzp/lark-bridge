import { CodexAppServerAdapter } from '../../../src/agent/codex/app-server';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NormalizedMessage } from '@larksuite/channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs';
import {
  parseModelRouteArgs,
  tryHandleCommand,
  type CommandContext,
  type Controls,
} from '../../../src/commands/index';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig, type RootConfig } from '../../../src/config/profile-schema';
import { runtimeProfileConfig } from '../../../src/config/profile-store';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { createFakeChannel } from '../../helpers/fake-channel';

const CHAT_ID = 'oc-model-command';
const roots: string[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('parseModelRouteArgs', () => {
  it('maps aliases, explicit triples and default', () => {
    const catalog = {
      providers: ['hybrid', 'deepseek_native'],
      models: ['gpt-6-astra', 'gpt-5.6-sol', 'deepseek-flash'].map(model => ({
        model, modelProvider: model === 'deepseek-flash' ? 'deepseek_native' : 'hybrid',
        efforts: ['high', 'xhigh', 'max'], defaultEffort: 'high',
      })),
    };
    expect(parseModelRouteArgs('', catalog)).toEqual({ action: 'show' });
    expect(parseModelRouteArgs('default', catalog)).toEqual({ action: 'clear' });
    expect(parseModelRouteArgs('gpt6', catalog)).toEqual({
      action: 'set',
      route: { model: 'gpt-6-astra', modelProvider: 'hybrid', reasoningEffort: 'high' },
    });
    expect(parseModelRouteArgs('ds', catalog)).toEqual({
      action: 'set',
      route: { model: 'deepseek-flash', modelProvider: 'deepseek_native', reasoningEffort: 'max' },
    });
    expect(parseModelRouteArgs('gpt-5.6-sol hybrid xhigh', catalog)).toEqual({
      action: 'set',
      route: { model: 'gpt-5.6-sol', modelProvider: 'hybrid', reasoningEffort: 'xhigh' },
    });
    expect(parseModelRouteArgs('nope', catalog).action).toBe('error');
    expect(parseModelRouteArgs('a b c d', catalog).action).toBe('error');
  });
});

describe('/model command', () => {
  it('keeps the ds alias with validated external-provider metadata', async () => {
    const h = await createHarness();
    await h.command('/model ds high');
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]).toEqual({
      model: 'deepseek-flash', modelProvider: 'deepseek_native', reasoningEffort: 'high',
      modelCatalog: join(h.rootDir, 'codex-home', 'models.json'),
    });
    await h.command('/model ds xhigh');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('不支持思考程度') });
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]?.reasoningEffort).toBe('high');
  });

  it('reports discovery failure without changing settings; default still works', async () => {
    const h = await createHarness({ chatModelOverrides: { [CHAT_ID]: { model: 'old', modelProvider: 'hybrid' } } });
    h.controls.profileConfig.codex!.binaryPath = '/missing-codex-binary';
    const before = await readRoot(h.rootDir);
    await h.command('/model');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('无法读取') });
    expect(await readRoot(h.rootDir)).toEqual(before);
    await h.command('/model default');
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]).toBeUndefined();
  });

  it('does not expose Codex routes for another agent kind', async () => {
    const h = await createHarness();
    h.controls.profileConfig.agentKind = 'claude';
    await h.command('/model gpt6 high');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('仅适用于 Codex') });
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]).toBeUndefined();
  });

  it('lists the live catalog with supported efforts without changing settings', async () => {
    const h = await createHarness();
    const before = await readRoot(h.rootDir);
    await h.command('/model');
    const text = h.channel.sent.at(-1)?.content as { markdown: string };
    expect(text.markdown).toContain('gpt-future');
    expect(text.markdown).toContain('low / high / xhigh');
    expect(text.markdown).not.toContain('hidden-model');
    expect(text.markdown).toContain('/model gpt-6-astra xhigh');
    expect(await readRoot(h.rootDir)).toEqual(before);
  });

  it.each(['gpt-6-astra', 'gpt6', 'gpt-future'])('selects %s and effort, updating live memory only for this chat', async (model) => {
    const other = { model: 'other', modelProvider: 'hybrid' };
    const h = await createHarness({ chatModelOverrides: { oc_other: other } });
    await h.command(`/model ${model} xhigh`);
    const routes = h.controls.profileConfig.preferences.chatModelOverrides;
    expect(routes?.[CHAT_ID]).toEqual({
      model: model === 'gpt6' ? 'gpt-6-astra' : model,
      modelProvider: 'hybrid', reasoningEffort: 'xhigh',
    });
    expect(routes?.oc_other).toEqual(other);
    expect(h.controls.restart).not.toHaveBeenCalled();
  });

  it.each(['gpt-future ultra', 'gpt-future xhig', 'unknown xhigh', 'gpt-future missing high'])('rejects %s without persisting it', async (args) => {
    const h = await createHarness();
    const before = await readRoot(h.rootDir);
    await h.command(`/model ${args}`);
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('❌') });
    expect(await readRoot(h.rootDir)).toEqual(before);
  });

  it('switches the chat route in config and in the live controls (no restart)', async () => {
    const h = await createHarness();

    await h.command('/model gpt6');

    expect(h.channel.sent.at(-1)?.content).toMatchObject({
      markdown: expect.stringContaining('已切换为'),
    });
    const stored = await readRoot(h.rootDir);
    expect(stored.profiles.codex!.preferences.chatModelOverrides?.[CHAT_ID]).toEqual({
      model: 'gpt-6-astra',
      modelProvider: 'hybrid',
      reasoningEffort: 'high',
    });
    // The object the run flow resolves its route from is refreshed in place.
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]).toMatchObject({
      model: 'gpt-6-astra',
      modelProvider: 'hybrid',
    });
  });

  it('clears the chat route with /model default', async () => {
    const h = await createHarness({
      chatModelOverrides: {
        [CHAT_ID]: { model: 'deepseek-flash', modelProvider: 'deepseek_native' },
      },
    });

    await h.command('/model default');

    const stored = await readRoot(h.rootDir);
    expect(stored.profiles.codex!.preferences.chatModelOverrides?.[CHAT_ID]).toBeUndefined();
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]).toBeUndefined();
    expect(h.channel.sent.at(-1)?.content).toMatchObject({
      markdown: expect.stringContaining('账号默认'),
    });
  });

  it('rejects unknown models without touching the stored route', async () => {
    const h = await createHarness();

    await h.command('/model mystery-model');

    expect(h.channel.sent.at(-1)?.content).toMatchObject({
      markdown: expect.stringContaining('未知模型'),
    });
    const stored = await readRoot(h.rootDir);
    expect(stored.profiles.codex!.preferences.chatModelOverrides?.[CHAT_ID]).toBeUndefined();
  });
});

async function createHarness(
  preferences: RootConfig['profiles'][string]['preferences'] = {},
): Promise<{
  rootDir: string;
  channel: ReturnType<typeof createFakeChannel>;
  controls: Controls;
  command(content: string): Promise<boolean>;
}> {
  const rootDir = await mkdtemp(join(tmpdir(), 'bridge-model-command-'));
  roots.push(rootDir);
  const workspace = join(rootDir, 'workspace');
  const codexHome = join(rootDir, 'codex-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  // A routed chat must carry the catalog Codex resolves model metadata from.
  await writeJson(join(codexHome, 'models.json'), { models: [{ slug: 'deepseek-flash', default_reasoning_level: 'high',
    supported_reasoning_levels: ['low', 'high', 'max'].map(effort => ({ effort })) }] });

  const binary = join(rootDir, 'fake-codex.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const models = ['gpt-6-astra', 'gpt-future', 'hidden-model'].map(model => ({
  model, displayName: model, hidden: model === 'hidden-model',
  supportedReasoningEfforts: ['low', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })),
  defaultReasoningEffort: 'high',
}));
createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  if (!('id' in r)) return;
  const result = r.method === 'config/read'
    ? { config: { model_provider: 'hybrid', model_providers: { hybrid: {}, deepseek_native: {} } } }
    : r.method === 'model/list' ? { data: models, nextCursor: null } : {};
  console.log(JSON.stringify({ id: r.id, result }));
});
`);
  await chmod(binary, 0o700);

  const root: RootConfig = {
    schemaVersion: 2,
    activeProfile: 'codex',
    preferences: {},
    profiles: {
      codex: createDefaultProfileConfig({
        agentKind: 'codex',
        accounts: { app: { id: 'cli_codex', secret: '${APP_SECRET}', tenant: 'feishu' } },
        access: { admins: ['ou-admin'] },
        codex: { binaryPath: binary, codexHome },
      }),
    },
  };
  root.profiles.codex!.workspaces.default = workspace;
  root.profiles.codex!.preferences = { ...root.profiles.codex!.preferences, ...preferences };
  await writeJson(resolveAppPaths({ rootDir }).configFile, root);
  await writeFile(join(rootDir, 'active-profile'), 'codex\n', 'utf8');

  const appPaths = resolveAppPaths({ rootDir, profile: 'codex' });
  const channel = createFakeChannel();
  const sessions = new SessionStore(appPaths.sessionsFile);
  const workspaces = new WorkspaceStore(appPaths.workspacesFile);
  const controls = {
    profile: 'codex',
    profileConfig: root.profiles.codex!,
    botOwnerId: 'ou-admin',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
    configPath: appPaths.configFile,
    cfg: runtimeProfileConfig(root, 'codex'),
    processId: 'proc-model',
  } satisfies Controls;

  return {
    rootDir,
    channel,
    controls,
    command: (content: string) =>
      tryHandleCommand({
        channel: channel as unknown as CommandContext['channel'],
        msg: message(content),
        scope: CHAT_ID,
        chatMode: 'group',
        sessions,
        workspaces,
        agent: new CodexAppServerAdapter({ binary: controls.profileConfig.codex!.binaryPath, codexHome, profileStateDir: appPaths.profileDir }),
        activeRuns: new ActiveRuns(),
        controls,
      }),
  };
}

async function readRoot(rootDir: string): Promise<RootConfig> {
  return JSON.parse(await readFile(resolveAppPaths({ rootDir }).configFile, 'utf8')) as RootConfig;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function message(content: string): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 20)}`,
    chatId: CHAT_ID,
    chatType: 'group',
    senderId: 'ou-admin',
    senderName: 'Admin',
    content,
    resources: [],
    mentionedBot: true,
  } as unknown as NormalizedMessage;
}
