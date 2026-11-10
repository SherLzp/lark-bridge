import { codexCapability } from '../../../src/agent/capability';
import { startRunFlow, recordRunSessionEvent } from '../../../src/bot/run-flow';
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
    expect(h.agent.runOptions[0]?.forkSession).not.toBe(true);
    expect(h.agent.runOptions[0]?.prompt).toContain('"source":"schedule"');
    expect(h.send).toHaveBeenCalledWith('oc_chat', { markdown: 'verified local result' }, undefined);
    h.agent.setEvents([{ type: 'final_text', content: 'next' }, { type: 'done', terminationReason: 'normal' }]);
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('completed');
    expect(h.agent.runOptions[1]?.threadId).toBe('thread-local');
  });
  it('does not defer scheduled work behind an active IM conversation', async () => {
    const h = await harness();
    const release = h.activeRuns.reserve('oc_chat')!;
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('completed');
    expect(h.agent.runOptions).toHaveLength(1);
    release();
  });
  it('still defers overlapping executions of the same schedule', async () => {
    const h = await harness();
    const release = h.activeRuns.reserve(`schedule:${h.job.id}`)!;
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('deferred');
    expect(h.agent.runOptions).toHaveLength(0);
    release();
  });
  it('forks the originating chat context once, preserving its workspace and IM session', async () => {
    const h = await harness();
    const interactive = await manual(h);
    if (!interactive.ok) throw new Error('interactive run rejected');
    for await (const event of interactive.execution.subscribe()) {
      recordRunSessionEvent({ scopeId: 'oc_chat', sessions: h.deps.sessions,
        sessionCatalog: h.deps.sessionCatalog, capability: codexCapability(h.cfg), policy: interactive.policy, event });
    }
    h.cfg.workspaces.default = '/missing-profile-default';
    h.deps.workspaces.setCwd('oc_chat', h.job.binding.cwd);
    h.agent.setEvents([{ type: 'system', threadId: 'thread-schedule' },
      { type: 'final_text', content: 'schedule result' }, { type: 'done', terminationReason: 'normal' }]);
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('completed');
    expect(h.agent.runOptions[1]).toMatchObject({ threadId: 'thread-local', forkSession: true });
    expect(h.agent.runOptions[1]?.cwd).toBe(h.job.binding.cwd);
    h.agent.setEvents([{ type: 'done', terminationReason: 'normal' }]);
    const nextInteractive = await manual(h);
    if (!nextInteractive.ok) throw new Error('interactive resume rejected');
    expect(h.agent.runOptions[2]?.threadId).toBe('thread-local');
    expect(h.agent.runOptions[2]?.forkSession).not.toBe(true);
    for await (const _event of nextInteractive.execution.subscribe()) { /* finish */ }
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('failed');
    // Even a run without a final answer must resume only the schedule's session.
    expect(h.agent.runOptions[3]?.threadId).toBe('thread-schedule');
    expect(h.agent.runOptions[3]?.forkSession).not.toBe(true);
  });
  it('routes follow-ups and IM stop only to IM while a schedule is running', async () => {
    const h = await harness();
    const steers = vi.fn(async () => true);
    const agent = new FakeAgentAdapter({ id: 'codex', holdOpen: true, steer: steers, events: [
      [{ type: 'system', threadId: 'thread-schedule' }, { type: 'final_text', content: 'scheduled result' }],
      [{ type: 'system', threadId: 'thread-im' }],
    ] });
    h.deps.executor = new RunExecutor({ agent, activeRuns: h.activeRuns, pool: new ProcessPool(() => 2) });
    const cancel = new AbortController();
    const scheduled = runScheduledJob(h.job, h.deps, cancel.signal);
    cleanup.push(async () => { cancel.abort(); await scheduled; });
    await vi.waitFor(() => expect(agent.runs).toHaveLength(1));
    expect(await h.activeRuns.steerFollowUp('oc_chat', 'new human request')).toBe(false);
    expect(steers).not.toHaveBeenCalled();
    const interactive = await manual(h);
    expect(interactive.ok).toBe(true);
    if (!interactive.ok) throw new Error('IM blocked by schedule');
    const drained = (async () => { for await (const _event of interactive.execution.subscribe()) { /* finish */ } })();
    expect(await h.activeRuns.steerFollowUp('oc_chat', 'IM follow-up')).toBe(true);
    expect(steers).toHaveBeenCalledTimes(1);
    expect(steers).toHaveBeenCalledWith('IM follow-up', undefined);
    expect(h.activeRuns.interrupt('oc_chat')).toBe(true);
    await drained;
    expect(agent.runs[0]?.stopped).toBe(false);
    expect(agent.runs[1]?.stopped).toBe(true);
    agent.runs[0]!.complete();
    expect((await scheduled).status).toBe('completed');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith('oc_chat', { markdown: 'scheduled result' }, undefined);
  });
  it('keeps different schedules in the same chat on different session histories', async () => {
    const h = await harness();
    await runScheduledJob(h.job, h.deps, new AbortController().signal);
    h.agent.setEvents([{ type: 'system', threadId: 'thread-second-schedule' },
      { type: 'final_text', content: 'second' }, { type: 'done', terminationReason: 'normal' }]);
    await runScheduledJob({ ...h.job, id: 'second-schedule' }, h.deps, new AbortController().signal);
    expect(h.agent.runOptions[1]?.threadId).toBeUndefined();
    h.agent.setEvents([{ type: 'final_text', content: 'first again' }, { type: 'done', terminationReason: 'normal' }]);
    await runScheduledJob(h.job, h.deps, new AbortController().signal);
    expect(h.agent.runOptions[2]?.threadId).toBe('thread-local');
  });
  it('never inherits history from another workspace or policy', async () => {
    const h = await harness();
    const interactive = await manual(h);
    if (!interactive.ok) throw new Error('interactive run rejected');
    for await (const _event of interactive.execution.subscribe()) { /* finish */ }
    h.deps.sessionCatalog!.upsertActive({ scopeId: 'oc_chat', agentId: 'codex',
      cwdRealpath: '/another-workspace', policyFingerprint: interactive.policy.policyFingerprint,
      threadId: 'other-workspace-history' });
    h.deps.sessionCatalog!.upsertActive({ scopeId: 'oc_chat', agentId: 'codex',
      cwdRealpath: h.job.binding.cwd, policyFingerprint: 'different-policy', threadId: 'other-policy-history' });
    await runScheduledJob(h.job, h.deps, new AbortController().signal);
    expect(h.agent.runOptions[1]?.threadId).toBeUndefined();
    expect(h.agent.runOptions[1]?.forkSession).not.toBe(true);
  });
  it('isolates Claude legacy session storage as well as the catalog', async () => {
    const h = await harness();
    h.cfg.agentKind = 'claude';
    h.deps.sessions.set('oc_chat', 'session-im', h.job.binding.cwd);
    h.job.binding.agentKind = 'claude';
    const agent = new FakeAgentAdapter({ id: 'claude', events: [
      { type: 'system', sessionId: 'session-schedule' }, { type: 'text', delta: 'result' },
      { type: 'done', terminationReason: 'normal' },
    ] });
    h.deps.executor = new RunExecutor({ agent, activeRuns: h.activeRuns, pool: new ProcessPool(() => 2) });
    expect((await runScheduledJob(h.job, h.deps, new AbortController().signal)).status).toBe('completed');
    expect(agent.runOptions[0]).toMatchObject({ sessionId: 'session-im', forkSession: true });
    expect(h.deps.sessions.resumeFor('oc_chat', h.job.binding.cwd)).toBe('session-im');
    expect(h.deps.sessions.resumeFor(`schedule:${h.job.id}`, h.job.binding.cwd)).toBe('session-schedule');
    await runScheduledJob(h.job, h.deps, new AbortController().signal);
    expect(agent.runOptions[1]?.sessionId).toBe('session-schedule');
    expect(agent.runOptions[1]?.forkSession).not.toBe(true);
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

function manual(h: Awaited<ReturnType<typeof harness>>) {
  return startRunFlow({ scopeId: 'oc_chat', scope: { source: 'im', chatId: 'oc_chat', actorId: 'ou_user' },
    prompt: 'human request', attachments: [], access: { ok: true, reason: 'allowed-user' },
    capability: codexCapability(h.cfg), profileConfig: h.cfg, sessions: h.deps.sessions,
    sessionCatalog: h.deps.sessionCatalog, workspaces: h.deps.workspaces, executor: h.deps.executor, now: Date.now() });
}
