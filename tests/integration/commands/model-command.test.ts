import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    expect(parseModelRouteArgs('')).toEqual({ action: 'show' });
    expect(parseModelRouteArgs('default')).toEqual({ action: 'clear' });
    expect(parseModelRouteArgs('gpt6')).toEqual({
      action: 'set',
      route: { model: 'gpt-6-astra', modelProvider: 'hybrid' },
    });
    expect(parseModelRouteArgs('ds')).toEqual({
      action: 'set',
      route: { model: 'deepseek-flash', modelProvider: 'deepseek_native', reasoningEffort: 'max' },
    });
    expect(parseModelRouteArgs('gpt-5.6-sol hybrid xhigh')).toEqual({
      action: 'set',
      route: { model: 'gpt-5.6-sol', modelProvider: 'hybrid', reasoningEffort: 'xhigh' },
    });
    expect(parseModelRouteArgs('nope').action).toBe('error');
    expect(parseModelRouteArgs('a b c d').action).toBe('error');
  });
});

describe('/model command', () => {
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
      modelCatalog: join(h.rootDir, 'codex-home', 'models.json'),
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
  await writeJson(join(codexHome, 'models.json'), { models: [{ slug: 'gpt-6-astra' }] });

  const root: RootConfig = {
    schemaVersion: 2,
    activeProfile: 'codex',
    preferences: {},
    profiles: {
      codex: createDefaultProfileConfig({
        agentKind: 'codex',
        accounts: { app: { id: 'cli_codex', secret: '${APP_SECRET}', tenant: 'feishu' } },
        access: { admins: ['ou-admin'] },
        codex: { binaryPath: 'codex', codexHome },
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
        agent: { id: 'codex' } as unknown as CommandContext['agent'],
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
