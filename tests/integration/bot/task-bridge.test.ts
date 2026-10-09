import { join } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import type { Controls } from '../../../src/commands';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { SessionStore } from '../../../src/session/store';
import { SessionCatalog } from '../../../src/session/catalog';
import { WorkspaceStore } from '../../../src/workspace/store';
import { TaskBridge, TASK_EVENT, taskScopeId } from '../../../src/task/bridge';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { taskSdk, TASK_GUID } from '../../helpers/task-sdk';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const final = 'AAMP_RESULT_JSON: ' + JSON.stringify({ output: 'FEISHU_TASK_RESULT_JSON: ' + JSON.stringify({
  schema: 'feishu_task_result.v2', status: 'answered', summary: 'Verified answer', reply_written: false,
}) });
const normalEvents: AgentEvent[] = [
  { type: 'system', threadId: 'thread-task' },
  { type: 'final_text', content: final },
  { type: 'done', terminationReason: 'normal' },
];

async function harness(events = normalEvents, holdOpen = false) {
  const tmp = await createTmpProfile('task-bridge-');
  cleanups.push(tmp.cleanup);
  const sdk = taskSdk();
  let handler: ((payload: unknown) => void | Promise<void>) | undefined;
  const off = vi.fn(() => { handler = undefined; });
  const channel = {
    rawClient: sdk.raw, botIdentity: { openId: 'ou_bot', name: 'Existing bot' },
    onRawEvent: vi.fn((_key: string, cb: typeof handler) => { handler = cb; return off; }),
  } as unknown as LarkChannel;
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'codex', accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
    codex: { binaryPath: 'codex' },
  });
  profileConfig.task.enabled = true;
  profileConfig.workspaces.default = tmp.workspace;
  const controls = { profile: 'test', profileConfig, botOwnerId: 'ou_owner', ownerRefreshState: 'ok', cfg: {} } as unknown as Controls;
  const agent = new FakeAgentAdapter({ id: 'codex', events, holdOpen });
  const activeRuns = new ActiveRuns();
  const pool = new ProcessPool(() => 1);
  const executor = new RunExecutor({ agent, activeRuns, pool });
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const makeBridge = () => new TaskBridge({ channel, controls, executor, sessions, sessionCatalog, workspaces, stateDir: join(tmp.profile, 'task-agent') });
  const bridge = makeBridge();
  bridge.attach();
  cleanups.push(() => bridge.dispose());
  return { tmp, bridge, makeBridge, sdk, channel, off, agent, controls, activeRuns, pool, sessions, sessionCatalog,
    send: (eventTypes = ['task_create'], eventId = 'e1') => handler?.({
      event_id: eventId, task_guid: TASK_GUID, event_types: eventTypes,
    }),
  };
}

describe('reused Task Agent on the existing bridge', () => {
  it('does not register or subscribe unless the profile explicitly opts in', async () => {
    const h = await harness();
    h.controls.profileConfig.task.enabled = false;
    expect(await h.bridge.start()).toBe(false);
    await h.send();
    expect(h.sdk.request).not.toHaveBeenCalled();
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('rejects a corrupt claim ledger before any registration or execution', async () => {
    const h = await harness();
    const dir = join(h.tmp.profile, 'task-agent');
    await mkdir(dir);
    await writeFile(join(dir, 'claims.json'), '{broken');
    expect(await h.bridge.start()).toBe(false);
    await h.send();
    expect(h.sdk.request).not.toHaveBeenCalled();
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('does not spawn until its claim is durable, and can retry an unclaimed event', async () => {
    const h = await harness();
    await h.bridge.start();
    const path = join(h.tmp.profile, 'task-agent', 'claims.json');
    await mkdir(path);
    await h.send();
    expect(h.agent.runOptions).toHaveLength(0);
    await rm(path, { recursive: true });
    await h.send(['task_create'], 'retry');
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    expect(h.agent.runOptions).toHaveLength(1);
  });
  it('uses one raw subscription, the shared executor, and an isolated Codex session', async () => {
    const h = await harness();
    expect(await h.bridge.start()).toBe(true);
    await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    expect(h.channel.onRawEvent).toHaveBeenCalledOnce();
    expect(h.channel.onRawEvent).toHaveBeenCalledWith(TASK_EVENT, expect.any(Function));
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.runOptions[0]?.cwd).toBe(h.tmp.workspace);
    expect(h.agent.runOptions[0]?.prompt).toContain('Do the requested work');
    expect(h.agent.runOptions[0]?.prompt).toContain('LARK_CHANNEL');
    expect(h.sdk.comment).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: 'Verified answer' }) }));
    expect(h.sessionCatalog.entries().filter((entry) => entry.scopeId === taskScopeId(TASK_GUID))).toHaveLength(1);
    expect(h.sessionCatalog.entries().filter((entry) => entry.scopeId === 'oc_chat')).toHaveLength(0);
    await h.bridge.dispose();
    expect(h.off).toHaveBeenCalledOnce();
  });

  it.each(['unauthorized', 'unassigned', 'follower', 'done', 'already-running'])('does not execute a %s task', async (reason) => {
    const h = await harness();
    if (reason === 'unauthorized') h.sdk.task.creator.id = 'ou_other';
    if (reason === 'unassigned') h.sdk.task.members[0]!.id = 'cli_other';
    if (reason === 'follower') h.sdk.task.members[0]!.role = 'follower';
    if (reason === 'done') h.sdk.task.status = 'done';
    if (reason === 'already-running') h.sdk.task.agent_task_status = 2;
    await h.bridge.start();
    await h.send();
    await h.bridge.dispose();
    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.sdk.patch).not.toHaveBeenCalled();
    expect(h.sdk.comment).not.toHaveBeenCalled();
  });

  it('deduplicates task GUIDs across concurrent delivery and restart', async () => {
    const h = await harness();
    await h.bridge.start();
    await Promise.all([h.send(), h.send(['task_create'], 'e2')]);
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    await h.bridge.dispose();
    h.sdk.task.agent_task_status = 1;
    const restarted = h.makeBridge();
    restarted.attach();
    await restarted.start();
    await h.send(['task_create'], 'redelivered');
    await restarted.dispose();
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it.each<{ events: AgentEvent[] }>([
    { events: [{ type: 'error', message: 'agent failed', terminationReason: 'failed' }] },
    { events: [{ type: 'done', terminationReason: 'normal' }] },
    { events: [{ type: 'text', delta: 'partial' }] },
  ])('does not mark failed, empty, or unterminated streams completed', async ({ events }) => {
    const h = await harness(events);
    await h.bridge.start();
    await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(3));
    expect(h.sdk.patch.mock.calls.some(([args]) => (args.data.task as { agent_task_status?: number }).agent_task_status === 4)).toBe(false);
  });

  it('keeps the shared process cap and blocks a task when no slot is available', async () => {
    const h = await harness();
    const release = h.pool.tryAcquire()!;
    await h.bridge.start();
    await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(3));
    expect(h.agent.runOptions).toHaveLength(0);
    release();
  });

  it('stops a deleted task and detaches on shutdown without starting a second connection', async () => {
    const h = await harness([], true);
    await h.bridge.start();
    await h.send();
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    await h.send(['task_deleted'], 'delete');
    await vi.waitFor(() => expect(h.agent.runs[0]?.stopped).toBe(true));
    await h.bridge.dispose();
    expect(h.activeRuns.scopes()).toHaveLength(0);
    expect(h.off).toHaveBeenCalledOnce();
    expect(h.sdk.task.agent_task_status).not.toBe(4);
  });

  it('fails closed on initialization errors, without dispatching buffered events', async () => {
    const h = await harness();
    h.sdk.request.mockRejectedValueOnce(new Error('missing scope'));
    const event = h.send();
    expect(await h.bridge.start()).toBe(false);
    await event;
    await h.bridge.dispose();
    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.bridge.status()).toContain('missing scope');
  });
});
