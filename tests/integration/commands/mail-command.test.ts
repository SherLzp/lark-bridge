import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { loadClientMailRoutes } from '../../../src/mail/client-routes';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';
import { createTmpProfile } from '../../helpers/tmp-profile';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

describe('/mail admin command', () => {
  it('supports CRUD, hides cross-client list inside groups, fails closed on corrupt mail-notify.json, and pauses on /remove group', async () => {
    const tmp = await createTmpProfile('mail-command-');
    cleanups.push(tmp.cleanup);

    const channel = createFakeChannel();
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const activeRuns = new ActiveRuns();
    const agent = new FakeAgentAdapter();
    const profileConfig = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
      access: { admins: ['ou_admin'], allowedChats: ['oc_1111111111111111'] },
    });
    const controls: Controls = {
      profile: 'airax',
      profileConfig,
      botOwnerId: 'ou_owner',
      ownerRefreshState: 'ok',
      async refreshOwner() {},
      restart: vi.fn(async () => {}),
      exit: vi.fn(async () => {}),
      configPath: join(tmp.root, 'config.json'),
      cfg: profileConfig,
      processId: 'proc-mail',
      knownChats: [
        { id: 'oc_1111111111111111', name: 'Client A Group' },
        { id: 'oc_2222222222222222', name: 'Client B Secret Group' },
      ],
    };

    const profileDir = join(tmp.root, 'profiles', 'airax');
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await chmod(tmp.root, 0o700);
    await chmod(join(tmp.root, 'profiles'), 0o700);
    await chmod(profileDir, 0o700);
    const notifyConfigPath = join(profileDir, 'mail-notify.json');
    await writeFile(
      notifyConfigPath,
      JSON.stringify({ trackedAddresses: ['tax@example.co.jp'] }),
      { mode: 0o600 },
    );

    const run = async (
      text: string,
      opts: { chatId?: string; chatType?: 'group' | 'p2p'; senderId?: string } = {},
    ): Promise<string> => {
      const before = channel.sent.length;
      const msg: NormalizedMessage = {
        messageId: `om_${before + 1}`,
        chatId: opts.chatId ?? 'oc_1111111111111111',
        chatType: opts.chatType ?? 'group',
        senderId: opts.senderId ?? 'ou_owner',
        content: text,
        rawContentType: 'text',
        resources: [],
        mentions: [],
        mentionAll: false,
        mentionedBot: true,
        createTime: Date.now(),
      };
      const handled = await tryHandleCommand({
        channel: channel as unknown as CommandContext['channel'],
        msg,
        scope: msg.chatId,
        chatMode: msg.chatType === 'p2p' ? 'p2p' : 'group',
        sessions,
        workspaces,
        agent,
        activeRuns,
        controls,
      });
      expect(handled).toBe(true);
      const last = channel.sent.at(-1);
      return JSON.stringify(last?.content ?? '');
    };

    // Non-admin rejected
    const denied = await run('/mail bind client@example.jp', { senderId: 'ou_random' });
    expect(denied).toContain('管理员');

    // Own tracked address rejected
    const ownErr = await run('/mail bind tax@example.co.jp');
    expect(ownErr).toContain('本方监控邮箱');

    // Bind in Group A and Group B
    await run('/mail bind clienta@example.jp', { chatId: 'oc_1111111111111111' });
    await run('/mail bind clientb@example.jp', { chatId: 'oc_2222222222222222' });

    // Privacy check (P1-14): `/mail list` inside Group A MUST NOT expose Client B!
    const groupListReply = await run('/mail list', { chatId: 'oc_1111111111111111' });
    expect(groupListReply).toContain('clienta@example.jp');
    expect(groupListReply).not.toContain('Client B Secret Group');
    expect(groupListReply).not.toContain('clientb@example.jp');
    expect(groupListReply).toContain('保护客户隐私');

    // Admin DM `/mail list` shows both groups
    const dmListReply = await run('/mail list', { chatId: 'oc_dm_chat', chatType: 'p2p' });
    expect(dmListReply).toContain('Client A Group');
    expect(dmListReply).toContain('Client B Secret Group');

    // Insecure mail-notify.json fails closed on /mail bind (P1-7)
    await chmod(notifyConfigPath, 0o644);
    const failClosedReply = await run('/mail bind tax@example.co.jp');
    expect(failClosedReply).toContain('无法读取本方监控邮箱配置');
    await chmod(notifyConfigPath, 0o600);

    // Add, mode, off, on, unbind, remove
    const routesPath = join(profileDir, 'client-mail-routes.json');
    await run('/mail add alias@example.jp');
    await run('/mail mode notify_only');
    await run('/mail off');
    expect(loadClientMailRoutes(routesPath).routes.find((r) => r.chatId === 'oc_1111111111111111')).toMatchObject({
      enabled: false,
      mode: 'notify_only',
      emails: ['clienta@example.jp', 'alias@example.jp'],
    });
    await run('/mail on');
    await run('/mail unbind alias@example.jp');
    expect(loadClientMailRoutes(routesPath).routes.find((r) => r.chatId === 'oc_1111111111111111')?.emails).toEqual([
      'clienta@example.jp',
    ]);

    // Real `/remove group` revocation coupling (N2): pauses enabled mail route even if mail-notify.json is broken!
    await chmod(notifyConfigPath, 0o644);
    const removeGroupReply = await run('/remove group', { chatId: 'oc_1111111111111111' });
    expect(removeGroupReply).toContain('暂停');
    expect(loadClientMailRoutes(routesPath).routes.find((r) => r.chatId === 'oc_1111111111111111')?.enabled).toBe(
      false,
    );
    await chmod(notifyConfigPath, 0o600);

    // Corrupt client-mail-routes.json makes `/remove group` fail closed instead of silently leaving route behind!
    await writeFile(routesPath, '{corrupt', { mode: 0o600 });
    const failRevokeReply = await run('/remove group', { chatId: 'oc_1111111111111111' });
    expect(failRevokeReply).toContain('无法暂停本群的客户邮件自动对接路由');

    // Restore valid route file and test `/mail remove`
    await writeFile(
      routesPath,
      JSON.stringify({
        version: 1,
        routes: [
          {
            chatId: 'oc_1111111111111111',
            label: 'Client A Group',
            enabled: false,
            emails: ['clienta@example.jp'],
            mode: 'notify_only',
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
      { mode: 0o600 },
    );
    await run('/mail remove');
    expect(loadClientMailRoutes(routesPath).routes.find((r) => r.chatId === 'oc_1111111111111111')).toBeUndefined();
  });
});
