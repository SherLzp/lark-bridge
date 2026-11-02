import type { LarkChannel } from '@larksuite/channel';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { SessionStore } from '../../../src/session/store';
import { SessionCatalog } from '../../../src/session/catalog';
import { WorkspaceStore } from '../../../src/workspace/store';
import { authorizeScheduleBinding, runScheduledJob, type SchedulerDeps } from '../../../src/scheduler/runtime';
import type { Controls } from '../../../src/commands';
import type { ScheduleJob } from '../../../src/scheduler/contracts';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function harness() {
  const tmp = await createTmpProfile('scheduler-dispatch-');
  cleanup.push(() => tmp.cleanup());
  const cfg = createDefaultProfileConfig({ agentKind: 'codex', accounts: { app: { id: 'test', secret: 'test', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user'] }, codex: { binaryPath: 'codex' } });
  cfg.workspaces.default = tmp.workspace;
  const activeRuns = new ActiveRuns();
  const agent = new FakeAgentAdapter({ id: 'codex', events: [{ type: 'system', threadId: 'thread-local' }, { type: 'final_text', content: 'verified local result' }, { type: 'done', terminationReason: 'normal' }] });
  const send = vi.fn(async () => ({ messageId: 'sent-1' }));
  const deps: SchedulerDeps = { channel: { send } as unknown as LarkChannel, controls: { profile: 'test', profileConfig: cfg, cfg, ownerRefreshState: 'unknown', refreshOwner: async () => {}, restart: async () => {}, exit: async () => {}, configPath: join(tmp.root, 'config.json'), processId: 'test' } as Controls,
    executor: new RunExecutor({ agent, activeRuns, pool: new ProcessPool(() => 2) }),
    sessions: new SessionStore(join(tmp.profile, 'sessions.json')), sessionCatalog: new SessionCatalog(join(tmp.profile, 'catalog.json')), workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')) };
  cleanup.push(async () => { await activeRuns.stopAll(); await deps.sessions.flush(); await deps.sessionCatalog?.flush(); await deps.workspaces.flush(); });
  const job: ScheduleJob = { version: 1, id: 'schedule', queue: 'local', binding: { scopeId: 'oc_chat', chatId: 'oc_chat', chatType: 'p2p', actorId: 'ou_user', sourceMessageId: 'om_original', cwd: tmp.workspace, agentKind: 'codex' },
    spec: { title: 'Scheduled job', objective: 'Verify the work', key: 'one', at: new Date().toISOString() } };
  return { agent, activeRuns, cfg, deps, job, send };
}
describe('scheduled local dispatch', () => {
  it('uses the local executor and records real outbound receipt, then reuses that session', async () => {
    const h = await harness();
    const result = await runScheduledJob(h.job, h.deps, new AbortController().signal);
    expect(result).toMatchObject({ status: 'completed', messageId: 'sent-1' });
    expect(h.agent.runOptions[0]?.cwd).toBe(h.job.binding.cwd);
    expect(h.agent.runOptions[0]?.prompt).toContain('"source":"schedule"');
    expect(h.send).toHaveBeenCalledWith('oc_chat', { markdown: 'verified local result' }, undefined);
    h.agent.setEvents([{ type: 'final_text', content: 'next' }, { type: 'done', terminationReason: 'normal' }]);
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('completed');
    expect(h.agent.runOptions[1]?.threadId).toBe('thread-local');
  });
  it('defers a busy conversation without interrupting it', async () => {
    const h = await harness();
    const release = h.activeRuns.reserve('oc_chat')!;
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('deferred');
    expect(h.agent.runOptions).toHaveLength(0);
    release();
  });
  it('rechecks current permission and workspace, not the creation-time grant', async () => {
    const h = await harness();
    h.cfg.access.allowedUsers = ['ou_someone_else'];
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('failed');
    h.cfg.access.allowedUsers = ['ou_user'];
    h.job.binding.cwd = '/different-project';
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).error).toBe('schedule_execution_context_changed');
    expect(h.agent.runOptions).toHaveLength(0);
  });
  it('stops the exact local run on cancellation without sending a success reply', async () => {
    const h = await harness();
    const agent = new FakeAgentAdapter({ id: 'codex', holdOpen: true, events: [{ type: 'system', threadId: 'thread-held' }] });
    h.deps.executor = new RunExecutor({ agent, activeRuns: h.activeRuns, pool: new ProcessPool(() => 1) });
    const controller = new AbortController();
    const done = runScheduledJob(h.job, h.deps, controller.signal);
    while (!agent.runs.length) await new Promise(resolve => setTimeout(resolve, 5));
    controller.abort();
    expect((await done).status).toBe('canceled');
    expect(agent.runs[0]?.stopped).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
  });
  it('can still resolve ownership for get/cancel when the local workspace is unavailable', async () => {
    const h = await harness();
    h.cfg.workspaces.default = '/missing-scheduler-workspace';
    expect(await authorizeScheduleBinding(h.job.binding, h.deps, false)).toMatchObject({ actorId: 'ou_user' });
    await expect(authorizeScheduleBinding(h.job.binding, h.deps)).rejects.toThrow('schedule_workspace_unavailable');
  });
  it('never claims completion when delivery has no receipt', async () => {
    const h = await harness(); h.send.mockResolvedValue({ messageId: '' });
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).error).toBe('delivery_receipt_missing');
  });
});
