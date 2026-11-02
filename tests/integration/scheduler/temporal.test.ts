import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import type { Controls } from '../../../src/commands';
import { LocalScheduler } from '../../../src/scheduler/runtime';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Context } from '@temporalio/activity';
import { ScheduleService } from '../../../src/scheduler/service';
import type { ScheduleBinding, ScheduleResult, SignedSchedule } from '../../../src/scheduler/contracts';

const address = process.env.BRIDGE_TEMPORAL_TEST_ADDRESS;
// Run only against an explicitly supplied disposable local server, never the production tunnel.
describe.skipIf(!address)('real Temporal local scheduling', () => {
  let connection: Connection;
  let native: NativeConnection;
  let client: Client;
  let service: ScheduleService;
  let worker: Worker | undefined;
  let running: Promise<void> | undefined;
  const ids: string[] = [];
  const queue = `bridge-test-${randomUUID()}`;
  const calls: string[] = [];
  const binding: ScheduleBinding = { scopeId: 'chat', chatId: 'chat', chatType: 'p2p', actorId: 'user', sourceMessageId: 'message', cwd: '/workspace', agentKind: 'codex' };
  let failActivity = false;
  let holdActivity = false;
  async function startWorker() {
    worker = await Worker.create({ connection: native, namespace: 'default', taskQueue: queue,
      workflowBundle: { codePath: fileURLToPath(new URL('../../../dist/schedule-workflows.cjs', import.meta.url)) },
      shutdownGraceTime: '1 second', maxHeartbeatThrottleInterval: '500 milliseconds',
      activities: { executeLocalSchedule: async (input: SignedSchedule): Promise<ScheduleResult> => {
        const job = service.verify(input, Context.current().info.workflowExecution?.workflowId ?? '');
        Context.current().heartbeat();
        calls.push(job.id);
        if (failActivity) throw new Error('simulated_uncertain_external_effect');
        if (holdActivity) {
          const ctx = Context.current();
          const timer = setInterval(() => ctx.heartbeat(), 100);
          try { await ctx.cancelled; } finally { clearInterval(timer); }
        }
        return { status: 'completed', runId: 'local-run', messageId: 'lark-receipt' };
      } },
    });
    running = worker.run();
  }
  async function stopWorker() { if (worker) { worker.shutdown(); await running; worker = undefined; } }
  const input = (key: string, delay = 2000) => ({ title: 'test', objective: 'local test only', at: new Date(Date.now() + delay).toISOString(), key });
  beforeAll(async () => {
    if (!/^127\.0\.0\.1:17243$/.test(address!)) throw new Error('use_disposable_test_server_on_17243');
    connection = await Connection.connect({ address });
    native = await NativeConnection.connect({ address });
    client = new Client({ connection, namespace: 'default' });
    service = new ScheduleService(client, queue, 'test-signing-key');
  });
  afterAll(async () => {
    for (const id of ids) await client.workflow.getHandle(id).terminate('test cleanup').catch(() => {});
    await stopWorker(); await native?.close(); await connection?.close();
  });
  it('persists while this node is offline, recovers on a new worker, and deduplicates retries', async () => {
    const spec = input('offline', 800);
    const first = await service.create(binding, spec); ids.push(first.id);
    expect((await service.create(binding, spec)).replayed).toBe(true);
    expect(calls).toHaveLength(0);
    await new Promise(resolve => setTimeout(resolve, 1000));
    await startWorker();
    const result = await client.workflow.getHandle(first.id).result();
    expect(result).toMatchObject({ phase: 'completed', completedRuns: 1, lastResult: { messageId: 'lark-receipt' } });
    expect(calls.filter(id => id === first.id)).toHaveLength(1);
    expect((await service.create(binding, spec)).replayed).toBe(true);
    await expect(service.create(binding, { ...spec, objective: 'changed' })).rejects.toThrow('schedule_idempotency_conflict');
    await expect(service.get({ ...binding, actorId: 'other' }, first.id)).rejects.toThrow('schedule_not_in_current_scope');
  }, 20000);
  it('keeps a durable timer across worker shutdown and preserves one execution', async () => {
    const row = await service.create(binding, input('restart', 4000)); ids.push(row.id);
    await client.workflow.getHandle(row.id).query('scheduleState');
    await stopWorker();
    await new Promise(resolve => setTimeout(resolve, 4500));
    expect(calls.includes(row.id)).toBe(false);
    await startWorker();
    await client.workflow.getHandle(row.id).result();
    expect(calls.filter(id => id === row.id)).toHaveLength(1);
  }, 20000);
  it('cancels before due time without executing and lists only the current requester', async () => {
    const row = await service.create(binding, input('cancel', 60000)); ids.push(row.id);
    expect(await service.cancel(binding, row.id)).toMatchObject({ cancellationRequested: true, completed: false });
    expect(await client.workflow.getHandle(row.id).result()).toMatchObject({ phase: 'canceled' });
    expect(calls.includes(row.id)).toBe(false);
    expect((await service.list(binding)).schedules.map(s => s.id)).toContain(row.id);
    expect((await service.list({ ...binding, scopeId: 'another-chat' })).schedules).toEqual([]);
  }, 15000);
  it('waits for running activity cancellation before reporting the terminal canceled state', async () => {
    holdActivity = true;
    const row = await service.create(binding, input('running-cancel', 500)); ids.push(row.id);
    try {
      const deadline = Date.now() + 5000;
      while (!calls.includes(row.id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      expect(calls.includes(row.id)).toBe(true);
      expect(await service.cancel(binding, row.id)).toMatchObject({ cancellationRequested: true, completed: false });
      expect(await client.workflow.getHandle(row.id).result()).toMatchObject({ phase: 'canceled' });
      expect(calls.filter(id => id === row.id)).toHaveLength(1);
    } finally { holdActivity = false; }
  }, 15000);
  it('continues recurring work with bounded history and cancels the next occurrence', async () => {
    const spec = { ...input('recurring', 500), everySeconds: 60 };
    const row = await service.create(binding, spec); ids.push(row.id);
    const deadline = Date.now() + 5000;
    let observed: Awaited<ReturnType<typeof service.get>> | undefined;
    while (Date.now() < deadline) {
      observed = await service.get(binding, row.id);
      if (observed.state?.phase === 'waiting' && observed.state.completedRuns === 1) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    expect(observed?.state).toMatchObject({ phase: 'waiting', completedRuns: 1 });
    expect((await service.create(binding, spec)).replayed).toBe(true);
    await service.cancel(binding, row.id);
    expect(await client.workflow.getHandle(row.id).result()).toMatchObject({ phase: 'canceled', completedRuns: 1 });
    expect(calls.filter(id => id === row.id)).toHaveLength(1);
  }, 15000);
  it('does not retry an activity with an uncertain external effect', async () => {
    failActivity = true;
    const row = await service.create(binding, input('no-blind-retry', 500)); ids.push(row.id);
    await expect(client.workflow.getHandle(row.id).result()).rejects.toThrow();
    expect(calls.filter(id => id === row.id)).toHaveLength(1);
    expect(await service.get(binding, row.id)).toMatchObject({ workflowStatus: 'FAILED' });
    failActivity = false;
  }, 15000);
  it('exposes the built CLI to a live local Bridge worker and returns its verified delivery', async () => {
    const tmp = await createTmpProfile('local-scheduler-e2e-');
    const paths = resolveAppPaths({ rootDir: tmp.root, profile: 'test' });
    const cfg = createDefaultProfileConfig({ agentKind: 'codex', accounts: { app: { id: 'test-app', secret: 'test-secret', tenant: 'feishu' } }, access: { allowedUsers: ['user'] }, codex: { binaryPath: 'codex' } });
    cfg.workspaces.default = tmp.workspace;
    const controls = { profile: 'test', profileConfig: cfg, cfg, ownerRefreshState: 'unknown', refreshOwner: async () => {}, restart: async () => {}, exit: async () => {}, configPath: paths.configFile, processId: 'test' } as Controls;
    const activeRuns = new ActiveRuns();
    const agent = new FakeAgentAdapter({ id: 'codex', events: [{ type: 'system', threadId: 'thread-e2e' }, { type: 'final_text', content: 'local result' }, { type: 'done', terminationReason: 'normal' }] });
    const messages: string[] = [];
    const channel = { send: async (chat: string) => { messages.push(chat); return { messageId: 'e2e-delivery' }; } } as unknown as LarkChannel;
    const sessions = new SessionStore(paths.sessionsFile);
    const workspaces = new WorkspaceStore(paths.workspacesFile);
    const local = new LocalScheduler({ channel, controls, executor: new RunExecutor({ agent, activeRuns, pool: new ProcessPool(() => 1) }), sessions, workspaces },
      { address: address!, namespace: 'default', workerId: `test-${randomUUID()}` }, join(paths.profileDir, 'scheduler-endpoint.json'), 'test-secret');
    let id: string | undefined;
    const cli = async (...args: string[]) => {
      const result = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../../dist/cli.js', import.meta.url)), 'schedule', ...args],
        { env: { ...process.env, LARK_CHANNEL: '1', LARK_CHANNEL_HOME: tmp.root, LARK_CHANNEL_PROFILE: 'test' } });
      return JSON.parse(result.stdout);
    };
    try {
      local.remember({ scopeId: 'chat-e2e', chatId: 'chat-e2e', chatType: 'p2p', actorId: 'user', sourceMessageId: 'message-e2e' });
      await local.start(fileURLToPath(new URL('../../../dist/schedule-workflows.cjs', import.meta.url)));
      const created = await cli('create', '--message-id', 'message-e2e', '--title', 'E2E', '--objective', 'run locally', '--at', new Date(Date.now() + 2000).toISOString(), '--key', 'e2e');
      id = created.id;
      expect(created.persisted).toBe(true);
      await client.workflow.getHandle(id!).result();
      const fetched = await cli('get', id!, '--message-id', 'message-e2e');
      expect(fetched.state).toMatchObject({ phase: 'completed', lastResult: { messageId: 'e2e-delivery' } });
      expect(agent.runOptions).toHaveLength(1);
      expect(agent.runOptions[0]?.cwd).toBe(tmp.workspace);
      expect(messages).toEqual(['chat-e2e']);
    } finally {
      if (id) await client.workflow.getHandle(id).terminate('cleanup').catch(() => {});
      await local.close(); await activeRuns.stopAll(); await sessions.flush(); await workspaces.flush(); await tmp.cleanup();
    }
  }, 20000);
  it('rejects a forged or cross-workflow dispatch even if someone can submit to Temporal', async () => {
    const row = await service.create(binding, input('signed', 60000)); ids.push(row.id);
    const signed: SignedSchedule = service.sign({ version: 1, id: row.id, queue, binding, spec: input('signed') });
    expect(service.verify(signed, row.id).id).toBe(row.id);
    expect(() => service.verify(signed, 'different-workflow')).toThrow('schedule_invalid_authority');
    signed.job.spec.objective = 'tampered';
    expect(() => service.verify(signed, row.id)).toThrow('schedule_invalid_authority');
    await service.cancel(binding, row.id);
  });
});
