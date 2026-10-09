import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { OapiFeishuTaskClient, normalizeFeishuTaskEvent } from '@iluolyx/aamp-feishu-bridge/dist/task/feishu.js';
import { FeishuTaskBridgeRuntime, type FeishuTaskBridgeRuntimeOptions } from '@iluolyx/aamp-feishu-bridge/dist/task/runtime.js';
import { buildFeishuTaskId } from '@iluolyx/aamp-feishu-bridge/dist/task/dispatch.js';
import { classifyFeishuTaskEvent } from '@iluolyx/aamp-feishu-bridge/dist/task/events.js';
import type { FeishuTaskEvent, FeishuTaskEventKind } from '@iluolyx/aamp-feishu-bridge/dist/task/types.js';
import { claudeCapability, codexCapability } from '../agent/capability';
import { promptSection } from '../agent/prompt';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import type { Controls } from '../commands';
import { getAgentStopGraceMs } from '../config/schema';
import { log } from '../core/logger';
import { canUseDm } from '../policy/access';
import type { MediaCache } from '../media/cache';
import { toPolicyAttachment, toPromptAttachment } from '../media/attachment';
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
  event: FeishuTaskEvent;
  kind: FeishuTaskEventKind;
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
  media: MediaCache;
}

/** Only the local execution/permission adapter is bridge-owned; the package owns Task protocol and delivery. */
export class TaskBridge extends EventEmitter implements LocalClient {
  private readonly feishu: OapiFeishuTaskClient;
  private readonly runtime: FeishuTaskBridgeRuntime;
  private readonly tasks = new Map<string, LocalTask>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly jobTails = new Map<string, Promise<void>>();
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
    }, {
      configDir: deps.stateDir, feishuClient: this.feishu, aampClient: this, logger,
      incomingAttachmentPolicy: () => deps.controls.profileConfig.attachments,
    });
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
        if (!Array.isArray(claims) || !claims.every(validClaim)) {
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
    task.dispatch = dispatch;
    return { taskId: dispatch.taskId!, messageId: dispatch.taskId! };
  }

  status(): string {
    const error = this.error ?? this.runtime.getStateSnapshot().lastError;
    return `任务接入：${this.online && !this.disposed ? '已连接（复用现有连接）' : '未就绪'}；活动任务 ${this.tasks.size}` +
      (error ? `\n${error}` : '');
  }

  async stop(guid: string, silent = false): Promise<boolean> {
    const tasks = [...this.tasks.values()].filter((t) => t.guid === guid);
    if (!tasks.length) return false;
    for (const [index, task] of tasks.entries()) {
      task.cancelled = true;
      task.silent = silent || index > 0;
    }
    await Promise.all(tasks.map((task) => task.execution?.stop()));
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.resolveReady(false);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.all([...new Set([...this.tasks.values()].map((t) => t.guid))].map((guid) => this.stop(guid)));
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
    const kind = classifyFeishuTaskEvent(event.eventTypes);
    const running = [...this.tasks.values()].some((t) => t.guid === event.taskGuid);
    if (!kind && !running) return;
    const task = await this.readAssignedTask(event.taskGuid, kind === 'task_comment');
    if (this.disposed) return;
    if (!task) {
      if (running) await this.stop(event.taskGuid, true);
      return;
    }
    if (!kind) return;
    if (kind === 'task_create' && task.agent_task_status !== 1) return;
    if (kind === 'task_reminder_fire' && task.agent_task_status === 2 && !running) return;
    const actorId = await this.authorizeTrigger(event, kind, task);
    if (!actorId || this.disposed) return;
    const claim = kind === 'task_create' ? event.taskGuid :
      `${event.taskGuid}/${kind === 'task_comment' ? 'comment' : 'reminder'}/${encodeURIComponent(event.commentId ?? event.eventId)}`;
    if (this.claims.has(claim)) return;
    this.claims.add(claim);
    try {
      await writeFileAtomic(join(this.deps.stateDir, 'claims.json'), JSON.stringify([...this.claims]) + '\n', { mode: 0o600 });
    } catch (err) {
      this.claims.delete(claim);
      throw err;
    }
    const taskId = buildFeishuTaskId(event);
    const localTask: LocalTask = { guid: event.taskGuid, actorId, kind, event };
    this.tasks.set(taskId, localTask);
    if (this.disposed) { this.tasks.delete(taskId); return; }
    try {
      await this.handler?.({ ...flat, ...(event.commentId ? { comment_id: event.commentId } : {}) });
    } catch (err) {
      this.tasks.delete(taskId);
      if (await this.readAssignedTask(event.taskGuid, kind === 'task_comment')) {
        await this.feishu.markTaskWaitingForHuman(event.taskGuid);
      }
      throw err;
    }
    if (!localTask.dispatch || this.disposed) {
      this.tasks.delete(taskId);
      return;
    }
    const job = (this.jobTails.get(event.taskGuid) ?? Promise.resolve())
      .then(() => this.execute(taskId, localTask))
      .catch((err: unknown) => {
        this.error = err instanceof Error ? err.message : String(err);
        log.warn('task', 'run-delivery-failed', { error: this.error });
      })
      .finally(() => {
        this.jobs.delete(job); this.tasks.delete(taskId);
        if (this.jobTails.get(event.taskGuid) === job) this.jobTails.delete(event.taskGuid);
      });
    this.jobTails.set(event.taskGuid, job);
    this.jobs.add(job);
  }

  private async execute(taskId: string, task: LocalTask): Promise<void> {
    const help = async (message: string): Promise<void> => {
      if (!task.silent) this.emit('task.help_needed', {
        protocolVersion: '1.1', intent: 'task.help_needed', taskId,
        from: 'agent@local.invalid', to: 'bridge@local.invalid', question: message,
      });
      await this.runtime.flush();
    };
    try {
      if (task.cancelled || this.disposed) { await help('任务已中断。'); return; }
      const assigned = await this.readAssignedTask(task.guid, task.kind === 'task_comment');
      if (!assigned || await this.authorizeTrigger(task.event, task.kind, assigned) !== task.actorId) return;
      if (task.cancelled || this.disposed) { await help('任务已中断。'); return; }
      const profileConfig = this.deps.controls.profileConfig;
      const attachments = await this.deps.media.ingestRequired((task.dispatch!.attachments ?? []).map((a) => ({
        content: Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content),
        mime: a.contentType, originalName: a.filename,
      })), { ...profileConfig.attachments });
      task.dispatch!.attachments = undefined;
      await this.feishu.markTaskInProgress(task.guid);
      if (task.cancelled || this.disposed) { await help('任务已中断。'); return; }
      const { controls, sessions, sessionCatalog, workspaces, executor } = this.deps;
      const capability = profileConfig.agentKind === 'codex' ? codexCapability(profileConfig) : claudeCapability(profileConfig);
      const scopeId = taskScopeId(task.guid);
      const flow = await startRunFlow({
        scopeId, scope: { source: 'task', taskGuid: task.guid, actorId: task.actorId },
        prompt: `${task.dispatch!.bodyText}\n\n${task.dispatch!.promptRules ?? ''}\n\n` +
          promptSection('task_attachments', attachments.map(toPromptAttachment)) + '\n\n' +
          '本任务由 lark-channel-bridge 执行。普通 lark-cli 继承 LARK_CHANNEL 当前工作区；不要 unset LARK_CHANNEL 或绕回普通 profile。' +
          '任务入口不是私聊；缺少用户授权时请让用户私聊完成，不要在任务中发起 auth login。',
        attachments: attachments.map(toPolicyAttachment), access: canUseDm(profileConfig, controls, task.actorId),
        capability, profileConfig, sessions, sessionCatalog, workspaces, executor,
        now: Date.now(), nowait: true, stopGraceMs: getAgentStopGraceMs(controls.cfg),
        observability: { profile: controls.profile, agent: capability.agentId, source: 'task', stage: 'submit' },
      });
      if (!flow.ok) { await help(flow.rejectReason.userVisible); return; }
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
      if (task.cancelled || flow.execution.handle.interrupted) { await help('任务已中断。'); return; }
      if (!normal || !(output || text).trim()) { await help(failure); return; }
      if (!await this.readAssignedTask(task.guid, task.kind === 'task_comment') || task.cancelled) return;
      this.emit('task.result', {
        protocolVersion: '1.1', intent: 'task.result', taskId, status: 'completed',
        from: 'agent@local.invalid', to: 'bridge@local.invalid', output: output || text,
      });
      await this.runtime.flush();
    } catch (err) {
      await help(err instanceof Error ? err.message : String(err));
    }
  }

  private async readAssignedTask(guid: string, allowDone = false): Promise<Record<string, unknown> | undefined> {
    const response = await this.deps.channel.rawClient.task.v2.task.get({
      path: { task_guid: guid }, params: { user_id_type: 'open_id' },
    });
    if (response.code !== 0) throw new Error(`task.get failed: ${response.code ?? 'invalid response'}`);
    const task = record(response.data?.task);
    const members = Array.isArray(task.members) ? task.members : [];
    const appId = this.deps.controls.profileConfig.accounts.app.id;
    const assigned = members.some((m: unknown) => {
      const member = record(m);
      return typeof member.id === 'string' && member.type === 'app' && member.role === 'assignee' &&
        (member.id === appId || member.id === this.deps.channel.botIdentity?.openId);
    });
    if (!assigned || task.guid !== guid || (task.status !== 'todo' && !(allowDone && task.status === 'done'))) return undefined;
    return task;
  }

  private async authorizeTrigger(event: FeishuTaskEvent, kind: FeishuTaskEventKind, task: Record<string, unknown>): Promise<string | undefined> {
    let actorId: string | undefined;
    if (kind === 'task_comment') {
      const comment = event.commentId ? await this.feishu.getComment(event.commentId) :
        (await this.feishu.listComments(event.taskGuid))
          .filter((c) => c.content.trim())
          .sort((a, b) => (a.createdAt ?? a.updatedAt ?? '').localeCompare(b.createdAt ?? b.updatedAt ?? ''))
          .at(-1);
      if (!comment?.id || comment.authorType !== 'user' || comment.authorId !== this.deps.controls.botOwnerId) return undefined;
      event.commentId = comment.id;
      actorId = comment.authorId;
    } else {
      const creator = record(task.creator);
      if (creator.type === 'user' && typeof creator.id === 'string') actorId = creator.id;
    }
    return actorId && canUseDm(this.deps.controls.profileConfig, this.deps.controls, actorId).ok ? actorId : undefined;
  }
}

function validClaim(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const [guid, kind, id, extra] = value.split('/');
  return !!guid && validGuid(guid) && (kind === undefined ||
    ((kind === 'comment' || kind === 'reminder') && !!id && id.length <= 2048 && extra === undefined && !/\s/.test(id)));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
