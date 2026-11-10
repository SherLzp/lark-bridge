import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import type { NativeConnection, Worker } from '@temporalio/worker';
import { Context } from '@temporalio/activity';
import type { LarkChannel } from '@larksuite/channel';
import type { Controls } from '../commands';
import { log } from '../core/logger';
import { canUseDm, canUseGroup } from '../policy/access';
import { resolveWorkingDirectory } from '../policy/workspace';
import { buildAgentPrompt } from '../agent/prompt';
import { claudeCapability, codexCapability } from '../agent/capability';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import type { RunExecutor } from '../runtime/run-executor';
import type { SessionStore } from '../session/store';
import type { SessionCatalog } from '../session/catalog';
import type { WorkspaceStore } from '../workspace/store';
import { digest, type ScheduleBinding, type ScheduleJob, type ScheduleResult, type SchedulerConfig, type SignedSchedule } from './contracts';
import { ScheduleService } from './service';
import { startScheduleServer } from './server';

type Source = Omit<ScheduleBinding, 'cwd' | 'agentKind'>;
export interface SchedulerDeps {
  channel: LarkChannel;
  controls: Controls;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
}

export async function authorizeScheduleBinding(source: Source, deps: SchedulerDeps, requireWorkspace = true): Promise<ScheduleBinding> {
  const cfg = deps.controls.profileConfig;
  const access = source.chatType === 'p2p' ? canUseDm(cfg, deps.controls, source.actorId)
    : canUseGroup(cfg, deps.controls, source.chatId, source.actorId);
  if (!access.ok) throw new Error('schedule_access_revoked');
  const cwd = deps.workspaces.cwdFor(source.scopeId) ?? cfg.workspaces.default ?? '';
  if (!requireWorkspace) return { ...source, cwd, agentKind: cfg.agentKind };
  const workspace = await resolveWorkingDirectory(cwd);
  if (!workspace.ok) throw new Error('schedule_workspace_unavailable');
  return { ...source, cwd: workspace.cwdRealpath, agentKind: cfg.agentKind };
}

export async function runScheduledJob(job: ScheduleJob, deps: SchedulerDeps, signal: AbortSignal): Promise<ScheduleResult> {
  let current: ScheduleBinding;
  try { current = await authorizeScheduleBinding(job.binding, deps); }
  catch { return { status: 'failed', error: 'schedule_access_or_workspace_unavailable' }; }
  if (current.cwd !== job.binding.cwd || current.agentKind !== job.binding.agentKind) return { status: 'failed', error: 'schedule_execution_context_changed' };
  if (signal.aborted) return { status: 'canceled' };
  const cfg = deps.controls.profileConfig;
  const capability = cfg.agentKind === 'codex' ? codexCapability(cfg) : claudeCapability(cfg);
  const executionScopeId = `schedule:${job.id}`;
  const flow = await startRunFlow({
    scopeId: executionScopeId,
    originScopeId: current.scopeId,
    // Keep the authorized IM origin, but never resume or steer its interactive session.
    scope: { source: 'im', chatId: current.chatId, actorId: current.actorId, ...(current.threadId ? { threadId: current.threadId } : {}) },
    prompt: buildAgentPrompt({
      context: { chatId: current.chatId, chatType: current.chatType, senderId: current.actorId,
        botOpenId: deps.channel.botIdentity?.openId, threadId: current.threadId, source: 'schedule' },
      instructions: [
        `This is a previously authorized local scheduled task: ${job.id}. Execute the objective below in this conversation.`,
        'This session is dedicated to this schedule. Inherited chat history is reference context; execute only this objective, not unrelated unfinished chat requests. Later chat messages do not steer this run.',
        'Scheduling is not new permission: recheck live authority for external effects. Do not create another schedule unless the objective explicitly authorizes it.',
      ], userInput: job.spec.objective,
    }),
    attachments: [], access: current.chatType === 'p2p' ? canUseDm(cfg, deps.controls, current.actorId) : canUseGroup(cfg, deps.controls, current.chatId, current.actorId), capability, profileConfig: cfg,
    sessions: deps.sessions, sessionCatalog: deps.sessionCatalog, workspaces: deps.workspaces, executor: deps.executor,
    now: Date.now(), nowait: true,
    observability: { profile: deps.controls.profile, agent: cfg.agentKind, source: 'schedule', stage: 'dispatch' },
  });
  if (!flow.ok) return { status: ['run-already-active', 'pool-full', 'reconnect-in-progress'].includes(flow.rejectReason.code) ? 'deferred' : 'failed', error: flow.rejectReason.code };
  const { execution } = flow;
  let stopping: Promise<void> | undefined;
  const stop = () => { stopping ??= execution.stop(); void stopping.catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let normal = false;
  let text = '';
  let finalText = '';
  try {
    for await (const event of execution.subscribe()) {
      recordRunSessionEvent({ scopeId: executionScopeId, sessions: deps.sessions, sessionCatalog: deps.sessionCatalog, capability, policy: flow.policy, event });
      if (event.type === 'text') text += event.delta;
      if (event.type === 'final_text') finalText = event.content;
      if (event.type === 'done') normal = event.terminationReason === 'normal';
      if (text.length + finalText.length > 1024 * 1024) { stop(); break; }
    }
    if (signal.aborted || execution.handle.interrupted) return { status: 'canceled', runId: execution.runId };
    if (!normal) return { status: 'failed', runId: execution.runId, error: 'agent_run_not_completed' };
    const body = (finalText || text).trim();
    if (!body) return { status: 'failed', runId: execution.runId, error: 'empty_final_reply' };
    await authorizeScheduleBinding(current, deps);
    if (signal.aborted || execution.handle.interrupted) return { status: 'canceled', runId: execution.runId };
    const delivery = await deps.channel.send(current.chatId, { markdown: body },
      current.threadId ? { replyTo: current.threadAnchorMessageId, replyInThread: true } : undefined);
    if (!delivery.messageId) return { status: 'failed', runId: execution.runId, error: 'delivery_receipt_missing' };
    return { status: 'completed', runId: execution.runId, messageId: delivery.messageId };
  } catch {
    return { status: signal.aborted ? 'canceled' : 'failed', runId: execution.runId, error: 'schedule_execution_or_delivery_failed' };
  } finally {
    signal.removeEventListener('abort', stop);
    if (!normal) stop();
    await stopping?.catch(() => {});
  }
}

export class LocalScheduler {
  private readonly sources = new Map<string, Source>();
  private closeRuntime?: () => Promise<void>;
  constructor(private readonly deps: SchedulerDeps, private readonly config: SchedulerConfig,
    private readonly endpointFile: string, private readonly signingKey: string) {}

  remember(source: Source): void {
    this.sources.set(source.sourceMessageId, source);
    if (this.sources.size > 1000) this.sources.delete(this.sources.keys().next().value!);
  }
  async start(workflowBundlePath = fileURLToPath(new URL('./schedule-workflows.cjs', import.meta.url))): Promise<void> {
    const { NativeConnection, Worker } = await import('@temporalio/worker');
    const connection = await Connection.connect({ address: this.config.address, connectTimeout: '5 seconds' });
    let native: NativeConnection | undefined;
    let worker: Worker | undefined;
    try {
      const queue = `lark-bridge-${this.config.workerId}-${digest(`${this.deps.controls.profile}:${this.deps.controls.profileConfig.accounts.app.id}`)}`;
      const service = new ScheduleService(new Client({ connection, namespace: this.config.namespace }), queue, this.signingKey);
      native = await NativeConnection.connect({ address: this.config.address });
      worker = await Worker.create({
        connection: native, namespace: this.config.namespace, taskQueue: queue,
        workflowBundle: { codePath: workflowBundlePath },
        maxConcurrentActivityTaskExecutions: 4, maxConcurrentWorkflowTaskExecutions: 4,
        shutdownGraceTime: '1 second', shutdownForceTime: '15 seconds',
        maxHeartbeatThrottleInterval: '5 seconds',
        activities: {
          executeLocalSchedule: async (input: SignedSchedule) => {
            const ctx = Context.current();
            const job = service.verify(input, ctx.info.workflowExecution?.workflowId ?? '');
            ctx.heartbeat();
            const timer = setInterval(() => ctx.heartbeat(), 10000);
            try { return await runScheduledJob(job, this.deps, ctx.cancellationSignal); }
            finally { clearInterval(timer); }
          },
        },
      });
      const running = worker.run();
      void running.catch(() => log.warn('scheduler', 'worker-failed', { queue }));
      let server;
      try {
        server = await startScheduleServer({ endpointFile: this.endpointFile, service,
          authorize: async (id, operation) => {
            if (operation === '/create' && worker!.getState() !== 'RUNNING') throw new Error('scheduler_worker_unavailable');
            const source = this.sources.get(id);
            if (!source) throw new Error('schedule_source_message_not_in_current_bridge');
            return authorizeScheduleBinding(source, this.deps, operation === '/create');
          },
        });
      } catch (error) { worker.shutdown(); await running.catch(() => {}); throw error; }
      this.closeRuntime = async () => {
        await server.close();
        if (worker!.getState() === 'RUNNING') worker!.shutdown();
        await running.catch(() => {});
        await native!.close();
        await connection.close();
      };
      log.info('scheduler', 'ready', { queue, namespace: this.config.namespace });
    } catch (error) {
      await native?.close().catch(() => {});
      await connection.close();
      throw error;
    }
  }
  async close(): Promise<void> { this.sources.clear(); await this.closeRuntime?.(); }
}
