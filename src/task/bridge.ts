import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { OapiFeishuTaskClient, normalizeFeishuTaskEvent } from '@iluolyx/aamp-feishu-bridge/dist/task/feishu.js';
import { FeishuTaskBridgeRuntime, type FeishuTaskBridgeRuntimeOptions } from '@iluolyx/aamp-feishu-bridge/dist/task/runtime.js';
import { buildFeishuTaskId } from '@iluolyx/aamp-feishu-bridge/dist/task/dispatch.js';
import { claudeCapability, codexCapability } from '../agent/capability';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import type { Controls } from '../commands';
import { getAgentStopGraceMs } from '../config/schema';
import { log } from '../core/logger';
import { canUseDm } from '../policy/access';
import { writeFileAtomic } from '../platform/atomic-write';
import type { RunExecution, RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';

export const TASK_EVENT = 'task.task.update_user_access_v2';
export const taskScopeId = (guid: string): string => `task:${guid}`;
const validGuid = (s: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
type LocalClient = NonNullable<FeishuTaskBridgeRuntimeOptions['aampClient']>;
type Dispatch = Parameters<LocalClient['sendTask']>[0];
interface LocalTask {
  guid: string;
  actorId: string;
  dispatch?: Dispatch;
  execution?: RunExecution;
  cancelled?: boolean;
  silent?: boolean;
}

export interface TaskBridgeDeps {
  channel: LarkChannel;
  controls: Controls;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  stateDir: string;
}

/** Only the local execution/permission adapter is bridge-owned; the package owns Task protocol and delivery. */
export class TaskBridge extends EventEmitter implements LocalClient {
  private readonly feishu: OapiFeishuTaskClient;
  private readonly runtime: FeishuTaskBridgeRuntime;
  private readonly tasks = new Map<string, LocalTask>();
  private readonly jobs = new Set<Promise<void>>();
  private claims = new Set<string>();
  private receiving = Promise.resolve();
  private handler?: (payload: unknown) => void | Promise<void>;
  private unsubscribe?: () => void;
  private disposed = false;
  private online = false;
  private error?: string;
  private resolveReady!: (ok: boolean) => void;
  private readonly ready = new Promise<boolean>((resolve) => { this.resolveReady = resolve; });

  constructor(private readonly deps: TaskBridgeDeps) {
    super();
    const app = deps.controls.profileConfig.accounts.app;
    const logger = {
      log: (message?: unknown) => log.info('task-package', 'message', { message: String(message) }),
      error: (message?: unknown) => log.warn('task-package', 'error', { message: String(message) }),
    };
    const feishuConfig = {
      appId: app.id,
      domain: app.tenant === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
      userIdType: 'open_id' as const,
      eventNames: [TASK_EVENT],
    };
    this.feishu = new OapiFeishuTaskClient(feishuConfig, {
      client: deps.channel.rawClient, logger, retryMaxAttempts: 1,
    });
    this.runtime = new FeishuTaskBridgeRuntime({
      version: 1, slug: deps.controls.profile, aampHost: '', targetAgentEmail: 'agent@local.invalid',
      agent: { type: deps.controls.profileConfig.agentKind, executionLocation: 'local' },
      // These are in-process protocol identities, not AAMP accounts or credentials.
      mailbox: { email: 'bridge@local.invalid', mailboxToken: '', smtpPassword: '', baseUrl: '' },
      feishu: feishuConfig, behavior: { ackComment: false },
    }, { configDir: deps.stateDir, feishuClient: this.feishu, aampClient: this, logger });
  }

  attach(): void {
    if (this.unsubscribe || this.disposed || !this.deps.controls.profileConfig.task.enabled) return;
    this.unsubscribe = this.deps.channel.onRawEvent(TASK_EVENT, (payload) => {
      this.receiving = this.receiving.then(() => this.receive(payload)).catch((err: unknown) => {
        this.error = err instanceof Error ? err.message : String(err);
        log.warn('task', 'dispatch-failed', { error: this.error });
      });
      // Await dispatch/persistence, never the agent turn, so retries cannot race the claim.
      return this.receiving;
    });
  }

  async start(): Promise<boolean> {
    if (!this.deps.controls.profileConfig.task.enabled || this.disposed) {
      this.resolveReady(false);
      return false;
    }
    try {
      try {
        const claims: unknown = JSON.parse(await readFile(join(this.deps.stateDir, 'claims.json'), 'utf8'));
        if (!Array.isArray(claims) || !claims.every((id) => typeof id === 'string' && validGuid(id))) {
          throw new Error('invalid task claim ledger');
        }
        this.claims = new Set(claims);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      await this.runtime.start({ registerFeishuEventHandlers: (handlers) => { this.handler = handlers[TASK_EVENT]; } });
      if (typeof this.handler !== 'function') throw new Error('task package did not expose a shared event handler');
      this.resolveReady(true);
      return true;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.resolveReady(false);
      log.warn('task', 'startup-failed', { error: this.error });
      return false;
    }
  }

  // LocalClient satisfies the package's transport contract without connecting to AAMP.
  async connect(): Promise<void> { this.online = true; }
  disconnect(): void { this.online = false; }

  async sendTask(dispatch: Dispatch): Promise<{ taskId: string; messageId: string }> {
    const task = dispatch.taskId ? this.tasks.get(dispatch.taskId) : undefined;
    if (!this.online || this.disposed || !task) throw new Error('unverified local task dispatch');
    // shortcut: text tasks only; add bounded MediaCache ingestion before enabling task attachments.
    if (dispatch.attachments?.length) throw new Error('当前本机适配器只接收文字任务，尚不支持任务附件。');
    task.dispatch = dispatch;
    return { taskId: dispatch.taskId!, messageId: dispatch.taskId! };
  }

  status(): string {
    const error = this.error ?? this.runtime.getStateSnapshot().lastError;
    return `任务接入：${this.online && !this.disposed ? '已连接（复用现有连接）' : '未就绪'}；活动任务 ${this.tasks.size}` +
      (error ? `\n${error}` : '');
  }

  async stop(guid: string, silent = false): Promise<boolean> {
    const task = [...this.tasks.values()].find((t) => t.guid === guid);
    if (!task) return false;
    task.cancelled = true;
    task.silent = silent;
    await task.execution?.stop();
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.resolveReady(false);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.all([...this.tasks.values()].map((t) => this.stop(t.guid)));
    await this.receiving;
    await Promise.allSettled([...this.jobs]);
    await this.runtime.stop();
  }

  private async receive(payload: unknown): Promise<void> {
    if (!await this.ready || this.disposed || !this.deps.controls.profileConfig.task.enabled) return;
    const raw = record(payload);
    const flat = raw.event ? { ...record(raw.header), ...record(raw.event) } : raw;
    const event = normalizeFeishuTaskEvent(flat);
    if (!event || !validGuid(event.taskGuid)) return;
    if (event.eventTypes.includes('task_deleted')) {
      await this.stop(event.taskGuid, true);
      return;
    }
    const creates = event.eventTypes.includes('task_create');
    const running = [...this.tasks.values()].some((t) => t.guid === event.taskGuid);
    if ((!creates && !running) || (creates && this.claims.has(event.taskGuid))) return;
    const authorized = await this.readAuthorizedTask(event.taskGuid);
    if (this.disposed) return;
    if (!authorized) {
      if (running) await this.stop(event.taskGuid, true);
      return;
    }
    if (!creates || authorized.task.agent_task_status !== 1) return;
    this.claims.add(event.taskGuid);
    try {
      await writeFileAtomic(join(this.deps.stateDir, 'claims.json'), JSON.stringify([...this.claims]) + '\n', { mode: 0o600 });
    } catch (err) {
      this.claims.delete(event.taskGuid);
      throw err;
    }
    const taskId = buildFeishuTaskId(event);
    const localTask: LocalTask = { guid: event.taskGuid, actorId: authorized.actorId };
    this.tasks.set(taskId, localTask);
    if (this.disposed) { this.tasks.delete(taskId); return; }
    try {
      await this.handler?.(flat);
    } catch (err) {
      this.tasks.delete(taskId);
      throw err;
    }
    if (!localTask.dispatch || this.disposed) {
      this.tasks.delete(taskId);
      return;
    }
    const job = this.execute(taskId, localTask).finally(() => { this.jobs.delete(job); this.tasks.delete(taskId); });
    this.jobs.add(job);
  }

  private async execute(taskId: string, task: LocalTask): Promise<void> {
    const help = (message: string): void => {
      if (!task.silent) this.emit('task.help_needed', {
        protocolVersion: '1.1', intent: 'task.help_needed', taskId,
        from: 'agent@local.invalid', to: 'bridge@local.invalid', question: message,
      });
    };
    try {
      if (task.cancelled || this.disposed) { help('任务已中断。'); return; }
      const authorized = await this.readAuthorizedTask(task.guid);
      if (!authorized || authorized.actorId !== task.actorId) return;
      if (task.cancelled || this.disposed) { help('任务已中断。'); return; }
      await this.feishu.markTaskInProgress(task.guid);
      if (task.cancelled || this.disposed) { help('任务已中断。'); return; }
      const { controls, sessions, sessionCatalog, workspaces, executor } = this.deps;
      const profileConfig = controls.profileConfig;
      const capability = profileConfig.agentKind === 'codex' ? codexCapability(profileConfig) : claudeCapability(profileConfig);
      const scopeId = taskScopeId(task.guid);
      const flow = await startRunFlow({
        scopeId, scope: { source: 'task', taskGuid: task.guid, actorId: task.actorId },
        prompt: `${task.dispatch!.bodyText}\n\n${task.dispatch!.promptRules ?? ''}\n\n` +
          '本任务由 lark-channel-bridge 执行。普通 lark-cli 继承 LARK_CHANNEL 当前工作区；不要 unset LARK_CHANNEL 或绕回普通 profile。' +
          '任务入口不是私聊；缺少用户授权时请让用户私聊完成，不要在任务中发起 auth login。',
        attachments: [], access: canUseDm(profileConfig, controls, task.actorId),
        capability, profileConfig, sessions, sessionCatalog, workspaces, executor,
        now: Date.now(), nowait: true, stopGraceMs: getAgentStopGraceMs(controls.cfg),
        observability: { profile: controls.profile, agent: capability.agentId, source: 'task', stage: 'submit' },
      });
      if (!flow.ok) { help(flow.rejectReason.userVisible); return; }
      task.execution = flow.execution;
      if (task.cancelled || this.disposed) await flow.execution.stop();
      let output = '';
      let text = '';
      let normal = false;
      let failure = '执行流未正常完成。';
      for await (const event of flow.execution.subscribe()) {
        recordRunSessionEvent({ scopeId, sessions, sessionCatalog, capability, policy: flow.policy, event });
        if (event.type === 'final_text') output = event.content;
        if (event.type === 'text') text += event.delta;
        if (event.type === 'error') failure = event.message;
        if (event.type === 'done') normal = event.terminationReason === 'normal';
      }
      if (task.cancelled || flow.execution.handle.interrupted) { help('任务已中断。'); return; }
      if (!normal || !(output || text).trim()) { help(failure); return; }
      if (!await this.readAuthorizedTask(task.guid) || task.cancelled) return;
      this.emit('task.result', {
        protocolVersion: '1.1', intent: 'task.result', taskId, status: 'completed',
        from: 'agent@local.invalid', to: 'bridge@local.invalid', output: output || text,
      });
    } catch (err) {
      help(err instanceof Error ? err.message : String(err));
    }
  }

  private async readAuthorizedTask(guid: string): Promise<{ task: Record<string, unknown>; actorId: string } | undefined> {
    const response = await this.deps.channel.rawClient.task.v2.task.get({
      path: { task_guid: guid }, params: { user_id_type: 'open_id' },
    });
    if (response.code !== 0) throw new Error(`task.get failed: ${response.code ?? 'invalid response'}`);
    const task = record(response.data?.task);
    const creator = record(task.creator);
    const actorId = typeof creator.id === 'string' && creator.type === 'user' ? creator.id : '';
    const members = Array.isArray(task.members) ? task.members : [];
    const appId = this.deps.controls.profileConfig.accounts.app.id;
    const assigned = members.some((m: unknown) => {
      const member = record(m);
      return typeof member.id === 'string' && member.type === 'app' && member.role === 'assignee' &&
        (member.id === appId || member.id === this.deps.channel.botIdentity?.openId);
    });
    if (!actorId || !assigned || task.guid !== guid || task.status !== 'todo' ||
        !canUseDm(this.deps.controls.profileConfig, this.deps.controls, actorId).ok) return undefined;
    return { task, actorId };
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
