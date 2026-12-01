import * as agy from '../../../src/agent/agy';
import { CodexAppServerAdapter } from '../../../src/agent/codex/app-server';
import * as usage from '../../../src/agent/usage';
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
import { savePreferencesConfig } from '../../../src/config/config-ops';
import { createDefaultProfileConfig, type RootConfig } from '../../../src/config/profile-schema';
import { runtimeProfileConfig } from '../../../src/config/profile-store';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { createFakeChannel } from '../../helpers/fake-channel';

const CHAT_ID = 'oc-model-command';
const roots: string[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(agy, 'listAgyModels').mockResolvedValue([]);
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
  it('lists a configured provider’s own models and saves its exact route', async () => {
    const h = await createHarness();
    const catalogs = join(h.rootDir, 'codex-home', 'model-catalogs');
    await mkdir(catalogs);
    const modelCatalog = join(catalogs, 'secondary.json');
    const metadata = { default_reasoning_level: 'high',
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }] };
    await writeJson(modelCatalog, { models: [
      { ...metadata, slug: 'second-provider-model', visibility: 'list' },
      { ...metadata, slug: 'second-hidden', visibility: 'hide' },
      { ...metadata, slug: 'gpt-6-astra', visibility: 'list' },
      { ...metadata, slug: 'wrong-effort', default_reasoning_level: 'max', visibility: 'list' },
    ] });
    await writeJson(join(catalogs, 'not_configured.json'), {
      models: [{ ...metadata, slug: 'unconfigured-model', visibility: 'list' }],
    });

    await h.command('/model');
    const listed = (h.channel.sent.at(-1)?.content as { markdown: string }).markdown;
    expect(listed).toContain('`second-provider-model`：high / xhigh');
    expect(listed).not.toContain('second-hidden');
    expect(listed).not.toContain('wrong-effort');
    expect(listed).not.toContain('unconfigured-model');
    expect(listed.split('\n').filter(line => line.startsWith('- `gpt-6-astra`：'))).toHaveLength(1);

    await h.command('/model second-provider-model xhigh');
    const route = { model: 'second-provider-model', modelProvider: 'secondary',
      reasoningEffort: 'xhigh', modelCatalog };
    const stored = await readRoot(h.rootDir);
    expect(stored.profiles.codex!.preferences.chatModelOverrides?.[CHAT_ID]).toEqual(route);
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]).toEqual(route);
    expect(h.controls.restart).not.toHaveBeenCalled();
  });

  it('keeps native model discovery available when an optional catalog is broken', async () => {
    const h = await createHarness();
    const catalogs = join(h.rootDir, 'codex-home', 'model-catalogs');
    await mkdir(catalogs);
    await writeFile(join(catalogs, 'secondary.json'), 'not json');
    await h.command('/model gpt6');
    expect(h.controls.profileConfig.preferences.chatModelOverrides?.[CHAT_ID]?.modelProvider).toBe('hybrid');
  });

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

describe('native AGY routes', () => {
  it('lists each native model’s efforts, rejects Carbon xhigh, and selects Opus through AGY', async () => {
    vi.spyOn(agy, 'listAgyModels').mockResolvedValue([
      { model: 'claude-opus-5-5', modelProvider: 'agy', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { model: 'gemini-4-carbon', modelProvider: 'agy', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { model: 'gemini-4-neon', modelProvider: 'agy', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    ]);
    const h = await createHarness();
    const before = await readRoot(h.rootDir);
    await h.command('/model');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({
      markdown: expect.stringContaining('claude-opus-5-5`（AGY）：low / medium / high（默认 high）'),
    });
    await h.command('/model gemini-4-carbon xhigh');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('不支持思考程度') });
    expect(await readRoot(h.rootDir)).toEqual(before);
    await h.command('/model claude-opus-5-5 xhigh');
    expect(await readRoot(h.rootDir)).toEqual(before);
    await h.command('/model claude-opus-5-5');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('原生 AGY') });
    expect((await readRoot(h.rootDir)).profiles.codex?.preferences.chatAgyModels?.[CHAT_ID])
      .toEqual({ model: 'claude-opus-5-5', reasoningEffort: 'high' });
  });

  it('switches Gemini to AGY and GPT back to Codex without overwriting the scheduled Codex route', async () => {
    vi.spyOn(agy, 'listAgyModels').mockResolvedValue([
      { model: 'gemini-4-neon', modelProvider: 'agy', efforts: ['low', 'high'], defaultEffort: 'high' },
    ]);
    const existing = { model: 'gpt-future', modelProvider: 'hybrid', reasoningEffort: 'xhigh' };
    const h = await createHarness({ chatModelOverrides: { [CHAT_ID]: existing } });
    await h.command('/model');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('gemini-4-neon`（AGY）') });
    await h.command('/model gemini-4-neon low');
    const prefs = (await readRoot(h.rootDir)).profiles.codex?.preferences;
    expect(prefs).toMatchObject({
      chatAgyModels: { [CHAT_ID]: { model: 'gemini-4-neon', reasoningEffort: 'low' } },
      chatModelOverrides: { [CHAT_ID]: existing },
    });
    await h.command('/Fast');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('AGY 不支持 Codex 加速') });
    await h.command('/model gpt-6-astra xhigh');
    const codex = (await readRoot(h.rootDir)).profiles.codex?.preferences;
    expect(codex?.chatAgyModels?.[CHAT_ID]).toBeUndefined();
    expect(codex?.chatModelOverrides?.[CHAT_ID]?.model).toBe('gpt-6-astra');
  });

  it('does not send AGY models through any Codex provider or pick an unverified Gemini model', async () => {
    vi.spyOn(agy, 'listAgyModels').mockResolvedValue([
      { model: 'gemini-4-neon', modelProvider: 'agy', efforts: ['low'], defaultEffort: 'low' },
    ]);
    const h = await createHarness();
    const before = await readRoot(h.rootDir);
    for (const args of ['gemini-4-neon hybrid low', 'gemini-4-carbon', 'gemini-4-neon xhigh']) {
      await h.command('/model ' + args);
      expect((await readRoot(h.rootDir))).toEqual(before);
    }
  });

  it('does not activate AGY if the current profile is not full access', async () => {
    const list = vi.spyOn(agy, 'listAgyModels').mockResolvedValue([]);
    const h = await createHarness();
    h.controls.profileConfig.permissions.defaultAccess = 'read-only';
    await h.command('/model gemini-4-neon');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('全权限') });
    expect(list).not.toHaveBeenCalled();
    expect((await readRoot(h.rootDir)).profiles.codex?.preferences.chatAgyModels).toBeUndefined();
  });
});

describe('/usage', () => {
  it('does not query accounts for non-admins', async () => {
    const readAgy = vi.spyOn(usage, 'readAgyQuota');
    const readCodex = vi.spyOn(usage, 'readCodexQuota');
    const h = await createHarness();
    h.controls.botOwnerId = 'another-owner';
    h.controls.profileConfig.access.admins = [];
    expect(await h.command('/usage')).toBe(true);
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('仅管理员') });
    expect(readAgy).not.toHaveBeenCalled();
    expect(readCodex).not.toHaveBeenCalled();
  });

  it('reads actual windows independently without switching the chat model or showing provider credentials', async () => {
    vi.spyOn(usage, 'readAgyQuota').mockResolvedValue([{ name: 'Gemini 周额度', percent: 47.5 }]);
    const h = await createHarness();
    const before = await readRoot(h.rootDir);
    expect(await h.command('/usage')).toBe(true);
    const text = (h.channel.sent.at(-1)?.content as { markdown: string }).markdown;
    expect(text).toContain('Codex 7 天：剩余 82%');
    expect(text).toContain('Gemini 周额度：剩余 47.5%');
    expect(text).not.toContain('private-account');
    expect(await readRoot(h.rootDir)).toEqual(before);
  });

  it('separates a blocked quota read from the other provider', async () => {
    vi.spyOn(usage, 'readAgyQuota').mockRejectedValue(new Error('private account diagnostic'));
    const h = await createHarness();
    await h.command('/usage');
    const text = (h.channel.sent.at(-1)?.content as { markdown: string }).markdown;
    expect(text).toContain('Codex 7 天：剩余 82%');
    expect(text).toContain('AGY（Antigravity）');
    expect(text).toContain('查询失败');
    expect(text).not.toContain('private account diagnostic');
  });
});

describe('chat speed commands', () => {
  it('toggles the requested speed without changing the model or other chats', async () => {
    const h = await createHarness({ chatServiceTiers: { oc_other: 'ultrafast' } });
    const original = await readRoot(h.rootDir);
    for (const [command, tier, reply] of [
      ['/Fast', 'priority', 'Fast 已开启'],
      ['/fAsT', 'default', 'Fast 已关闭'],
      ['/Ultra    Fast', 'ultrafast', 'Ultra Fast 已开启'],
      ['/FAST', 'priority', 'Fast 已开启'],
      ['/Ultrafast', 'ultrafast', 'Ultra Fast 已开启'],
      ['/ultra fast', 'default', 'Ultra Fast 已关闭'],
    ] as const) {
      expect(await h.command(command)).toBe(true);
      expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining(reply) });
      expect(h.controls.profileConfig.preferences.chatServiceTiers).toEqual({ oc_other: 'ultrafast', [CHAT_ID]: tier });
      const stored = await readRoot(h.rootDir);
      expect(stored.profiles.codex?.preferences.chatServiceTiers?.[CHAT_ID]).toBe(tier);
      expect(stored.profiles.codex?.larkCli).toEqual(original.profiles.codex?.larkCli);
      expect(stored.profiles.codex?.preferences.chatModelOverrides).toBeUndefined();
    }
    expect(h.controls.restart).not.toHaveBeenCalled();
  });

  it('does not replace working Fast with an unsupported Ultra Fast', async () => {
    const h = await createHarness({
      chatModelOverrides: { [CHAT_ID]: { model: 'gpt-future', modelProvider: 'hybrid' } },
      chatServiceTiers: { [CHAT_ID]: 'priority' },
    });
    const before = await readRoot(h.rootDir);
    expect(await h.command('/Ultra Fast')).toBe(true);
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('不支持 Ultra Fast') });
    expect(await readRoot(h.rootDir)).toEqual(before);
  });

  it('honors disabled features but can always turn off an active override', async () => {
    const h = await createHarness({ chatServiceTiers: { [CHAT_ID]: 'priority' } });
    await writeFile(join(h.rootDir, 'disable-ultrafast'), '');
    const before = await readRoot(h.rootDir);
    await h.command('/Ultra Fast');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('不支持 Ultra Fast') });
    expect(await readRoot(h.rootDir)).toEqual(before);
    h.controls.profileConfig.codex!.binaryPath = '/missing-codex-binary';
    await h.command('/Fast');
    expect(h.controls.profileConfig.preferences.chatServiceTiers?.[CHAT_ID]).toBe('default');
  });

  it('resets to Standard on a model route change and reports the speed in /model', async () => {
    const h = await createHarness();
    await h.command('/Ultra Fast');
    await h.command('/model');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('速度：Ultra Fast') });
    await h.command('/model ds high');
    expect(h.controls.profileConfig.preferences.chatServiceTiers?.[CHAT_ID]).toBe('default');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('已恢复标准速度') });
    await h.command('/Fast');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('不支持 Fast') });
    expect(h.controls.profileConfig.preferences.chatServiceTiers?.[CHAT_ID]).toBe('default');
  });

  it('denies non-admins and does not forward malformed speed commands to the agent', async () => {
    const h = await createHarness();
    const before = await readRoot(h.rootDir);
    h.controls.botOwnerId = 'another-owner';
    h.controls.profileConfig.access.admins = [];
    expect(await h.command('/ULTRA FAST')).toBe(true);
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('仅管理员') });
    h.controls.botOwnerId = 'ou-admin';
    expect(await h.command('/Fast now')).toBe(true);
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('用法') });
    h.controls.profileConfig.agentKind = 'claude';
    expect(await h.command('/Fast')).toBe(true);
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ markdown: expect.stringContaining('仅适用于 Codex') });
    expect(await readRoot(h.rootDir)).toEqual(before);
  });

  it('two overlapping identical toggles cancel rather than lose an update', async () => {
    const h = await createHarness();
    await Promise.all([h.command('/Fast'), h.command('/Fast')]);
    expect((await readRoot(h.rootDir)).profiles.codex?.preferences.chatServiceTiers?.[CHAT_ID]).toBe('default');
  });

  it('a stale /config form write cannot restore an old acceleration setting', async () => {
    const h = await createHarness({ chatServiceTiers: { [CHAT_ID]: 'ultrafast' } });
    const stale = h.controls.profileConfig;
    await h.command('/Ultra Fast');
    await savePreferencesConfig(h.controls, { ...stale.preferences, showToolCalls: false },
      stale.access.requireMentionInGroup, stale.larkCli.identityPreset, stale.mode);
    expect((await readRoot(h.rootDir)).profiles.codex?.preferences).toMatchObject({
      chatServiceTiers: { [CHAT_ID]: 'default' }, showToolCalls: false,
    });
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
const { existsSync } = require('node:fs');
const argv = process.argv.slice(2);
const override = key => {
  const entry = argv.find(arg => arg.startsWith(key + '='));
  return entry ? JSON.parse(entry.slice(key.length + 1)) : undefined;
};
const models = ['gpt-6-astra', 'gpt-future', 'hidden-model'].map(model => ({
  model, displayName: model, hidden: model === 'hidden-model',
  supportedReasoningEfforts: ['low', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })),
  defaultReasoningEffort: 'high',
  serviceTiers: [{ id: 'priority' }, ...(model === 'gpt-6-astra' ? [{ id: 'ultrafast' }] : [])],
}));
createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  if (!('id' in r)) return;
  const result = r.method === 'config/read'
    ? { config: { model: override('model') ?? 'gpt-6-astra',
      model_provider: override('model_provider') ?? 'hybrid', model_providers: { hybrid: {}, deepseek_native: {}, secondary: {} } } }
    : r.method === 'account/rateLimits/read' ? { accountId: 'private-account',
      rateLimits: { primary: { usedPercent: 18, windowDurationMins: 10080 } } }
    : r.method === 'experimentalFeature/list' ? r.params.cursor === 'features-2' ? { data: [
      { name: 'fast_mode', enabled: true },
      { name: 'ultrafast_mode', enabled: !existsSync(${JSON.stringify(join(rootDir, 'disable-ultrafast'))}) },
    ], nextCursor: null } : { data: [], nextCursor: 'features-2' }
    : r.method === 'model/list' ? {
      data: override('model_provider') === 'deepseek_native'
        ? [{ ...models[0], model: 'deepseek-flash', serviceTiers: [] }]
        : models,
      nextCursor: null,
    } : {};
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
