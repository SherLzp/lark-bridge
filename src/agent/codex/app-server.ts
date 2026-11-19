import { readCodexModelCatalog } from './model-catalog';
import { serviceTierMode, speedLabel, type ModelRoute } from '../models';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { mergeProcessEnv, spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import { SpawnFailed } from '../../runtime/errors';
import { prefixBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { CodexJsonlTranslator, isCodexSafetyStop } from './jsonl';

export interface CodexAppServerAdapterOptions {
  binary: string;
  profileStateDir: string;
  codexHome?: string;
  inheritCodexHome?: boolean;
  sandbox?: SandboxMode;
  stopGraceMs?: number;
  larkChannel?: LarkChannelEnvContext;
  reasoningSummary?: 'none' | 'concise' | 'detailed';
}

type CodexChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

const REQUEST_TIMEOUT_MS = 15_000;
const TRANSPORT_RECOVERY_DELAYS_MS = [1_000, 3_000] as const;
const TRANSPORT_RECOVERY_INPUT = 'The previous turn was interrupted by a response transport failure. '
  + 'Continue the already authorized user request in this same conversation. First inspect saved '
  + 'tool results and existing work. Do not repeat completed actions; reconcile any uncertain side '
  + 'effects before retrying them. Continue only unfinished work and return the requested final result. '
  + 'Partial output is not proof of completion. Do not change the selected model or provider.';

export class CodexAppServerAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';

  private botIdentity: AgentBotIdentity | undefined;

  constructor(private readonly options: CodexAppServerAdapterOptions) {}

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'codex',
      agentName: 'Codex CLI',
      command: this.options.binary,
      binaryPath: this.options.binary,
      args: ['app-server', '--help'],
    });
  }

  async prepareRun(): Promise<void> {
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'codex app-server check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  listModels(cwd: string, speedRoute?: ModelRoute) {
    return readCodexModelCatalog({ binaryPath: this.options.binary,
      codexHome: this.options.codexHome, inheritCodexHome: this.options.inheritCodexHome },
    cwd, this.options.profileStateDir, speedRoute);
  }

  run(options: AgentRunOptions): AgentRun {
    if (!options.cwd) throw new Error('cwd is required for CodexAppServerAdapter.run');
    if (options.forkSession && !options.threadId) throw new Error('fork requires a source threadId');
    return new CodexAppServerRun(
      this.options,
      { ...options, cwd: options.cwd },
      this.botIdentity,
    );
  }
}

class CodexAppServerRun implements AgentRun {
  readonly runId: string;
  readonly events: AsyncIterable<AgentEvent>;
  readonly followUpMode = 'queue' as const;

  private readonly child: CodexChild;
  private readonly queue = new AsyncQueue<AgentEvent>();
  private readonly translator = new CodexJsonlTranslator();
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  private readonly exitPromise: Promise<void>;
  private readonly ready: Promise<void>;
  private writeTail = Promise.resolve();
  private steerTail = Promise.resolve();
  private requestId = 0;
  private steerId = 0;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private terminal = false;
  private stopRequested = false;
  private goalActive = false;
  private awaitingGoalTurn = false;
  private recoveryAttempts = 0;
  private recoveryPending = false;
  private recoveryTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly adapter: CodexAppServerAdapterOptions,
    private readonly options: AgentRunOptions & { cwd: string },
    private readonly botIdentity?: AgentBotIdentity,
  ) {
    this.runId = options.runId;
    this.events = this.queue;
    this.child = spawnProcess(adapter.binary, [
      'app-server',
      '--stdio',
      // Codex resolves model metadata (context window, compaction budget) from
      // its catalog; an unknown slug silently falls back to 272k/95%, which then
      // compacts long threads against the previous model.
      ...(options.modelCatalog
        ? ['-c', `model_catalog_json=${JSON.stringify(options.modelCatalog)}`]
        : []),
    ], {
      cwd: options.cwd,
      env: mergeProcessEnv(process.env, this.processEnv()),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as CodexChild;
    const stdout = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    stdout.on('line', (line) => this.receive(line));
    this.child.stderr.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) log.warn('app-server', 'stderr', { line: line.slice(0, 500) });
    });
    this.child.stdin.on('error', (error) => this.fail(error));
    this.child.on('error', (error) => this.fail(error));
    this.exitPromise = new Promise<void>((resolve) => {
      this.child.once('close', (code, signal) => {
        this.cancelRecovery();
        const error = new Error(`codex app-server exited: ${code ?? signal ?? 'unknown'}`);
        for (const request of this.pending.values()) {
          clearTimeout(request.timer);
          request.reject(error);
        }
        this.pending.clear();
        if (!this.terminal) {
          this.publish(
            this.translator.finish(this.stopRequested ? 'interrupted' : 'failed'),
          );
          this.terminal = true;
        }
        this.queue.close();
        stdout.close();
        resolve();
      });
    });
    this.ready = this.start().catch((error) => this.fail(error));
  }

  steer(prompt: string, images: readonly string[] = []): Promise<boolean> {
    const result = this.steerTail.then(() => this.sendSteer(prompt, images));
    this.steerTail = result.then(() => undefined);
    return result;
  }

  private async sendSteer(prompt: string, images: readonly string[]): Promise<boolean> {
    try {
      await this.ready;
      if (this.stopRequested || this.terminal || !this.threadId || !this.turnId) {
        return false;
      }
      const expectedTurnId = this.turnId;
      const result = recordValue(
        await this.request('turn/steer', {
          threadId: this.threadId,
          expectedTurnId,
          clientUserMessageId: `${this.runId}:steer:${++this.steerId}`,
          input: [
            { type: 'text', text: prompt },
            ...images.map((path) => ({ type: 'localImage', path })),
          ],
        }),
      );
      // A native continuation may already have replaced the acknowledged turn.
      if (this.turnId === expectedTurnId) {
        this.turnId = stringValue(result?.turnId) ?? this.turnId;
      }
      return true;
    } catch (error) {
      log.warn('app-server', 'steer-deferred', {
        runId: this.runId,
        message: errorMessage(error),
      });
      return false;
    }
  }

  async stop(): Promise<void> {
    if (this.stopRequested) return;
    this.stopRequested = true;
    this.cancelRecovery();
    try {
      await this.ready;
      if (!this.terminal && this.threadId && this.turnId) {
        await this.request('turn/interrupt', {
          threadId: this.threadId,
          turnId: this.turnId,
        });
      }
    } catch {
      // Process termination below is the fail-closed interrupt fallback.
    }
    this.child.stdin.end();
    if (await this.waitForExit(this.options.stopGraceMs ?? this.adapter.stopGraceMs ?? 5_000)) {
      return;
    }
    this.child.kill('SIGTERM');
    if (!(await this.waitForExit(1_000))) this.child.kill('SIGKILL');
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      void this.exitPromise.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private processEnv(): NodeJS.ProcessEnv {
    const env = buildLarkChannelEnv(this.adapter.larkChannel);
    if (this.adapter.codexHome) env.CODEX_HOME = this.adapter.codexHome;
    else if (this.adapter.inheritCodexHome === false) {
      env.CODEX_HOME = join(this.adapter.profileStateDir, 'codex-home');
    }
    return env;
  }

  private async start(): Promise<void> {
    if (!this.child.pid) throw new Error('failed to spawn codex app-server');
    await this.request('initialize', {
      clientInfo: {
        name: 'lark-channel-bridge',
        title: 'Lark Channel Bridge',
        version: '1',
      },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    await this.notify('initialized');
    if (this.options.threadId) {
      const history = await this.readThreadHistory(this.options.threadId);
      const blocked = history.turns.find(turn => isCodexSafetyStop(turn.error));
      if (blocked) {
        this.threadId = this.options.threadId;
        if (!this.options.forkSession) this.publish(this.translator.translate({type:'thread.started',thread_id:this.threadId}));
        this.finishTurn({status:'failed',error:blocked.error});
        return;
      }
    }
    const thread = this.options.threadId
      ? await this.request(this.options.forkSession ? 'thread/fork' : 'thread/resume', this.threadParams(this.options.threadId))
      : await this.request('thread/start', this.threadParams());
    const selected = recordValue(thread);
    if (this.options.modelProvider && (selected?.modelProvider !== this.options.modelProvider
      || selected?.model !== this.options.model
      || (this.options.reasoningEffort && selected?.reasoningEffort !== this.options.reasoningEffort))) {
      throw new Error('Codex selected a different provider/model/effort; refusing fallback');
    }
    const tier = this.options.serviceTier;
    if (tier && serviceTierMode(tier) !== serviceTierMode(selected?.serviceTier)) {
      const label = speedLabel(tier);
      throw new Error(`Codex 未接受 ${label}，本次未启动推理。`
        + (tier === 'default' ? '请检查 Codex 版本。' : `可发送 /${label} 关闭加速后重试。`));
    }
    log.info('app-server', 'model-selected', {
      model: selected?.model, modelProvider: selected?.modelProvider, reasoningEffort: selected?.reasoningEffort,
      serviceTier: selected?.serviceTier,
    });
    this.threadId = requiredString(recordValue(thread)?.thread, 'thread.id', 'id');
    if (this.options.forkSession && this.threadId === this.options.threadId) {
      throw new Error('Codex fork reused the source thread; refusing shared execution');
    }
    this.publish(
      this.translator.translate({ type: 'thread.started', thread_id: this.threadId }),
    );

    await this.startTurn([
      { type: 'text', text: prefixBridgeSystemPrompt(this.options.prompt, this.botIdentity) },
      ...(this.options.images ?? []).map((path) => ({ type: 'localImage', path })),
    ], this.runId);
  }

  private async startTurn(input: unknown[], clientUserMessageId: string): Promise<void> {
    const turn = recordValue(
      await this.request('turn/start', {
        threadId: this.threadId,
        clientUserMessageId,
        input,
        approvalPolicy: 'never',
        cwd: this.options.cwd,
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(this.options.reasoningEffort ? { effort: this.options.reasoningEffort } : {}),
        ...(this.adapter.reasoningSummary
          ? { summary: this.adapter.reasoningSummary }
          : {}),
      }),
    )?.turn;
    const startedTurnId = requiredString(turn, 'turn.id', 'id');
    if (!this.terminal && !this.awaitingGoalTurn && !this.recoveryPending) {
      this.turnId ??= startedTurnId;
    }
  }

  private threadParams(threadId?: string): Record<string, unknown> {
    return {
      ...(this.options.modelProvider ? { modelProvider: this.options.modelProvider } : {}),
      ...(this.options.serviceTier ? { serviceTier: this.options.serviceTier } : {}),
      ...(this.options.reasoningEffort ? { config: { model_reasoning_effort: this.options.reasoningEffort } } : {}),
      ...(threadId ? { threadId, excludeTurns: true } : {}),
      cwd: this.options.cwd,
      runtimeWorkspaceRoots: [this.options.cwd],
      approvalPolicy: 'never',
      sandbox: this.options.sandbox ?? this.adapter.sandbox ?? 'danger-full-access',
      ...(this.options.model ? { model: this.options.model } : {}),
    };
  }

  private receive(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = requestIdValue(message.id);
    if (typeof id === 'number' && ('result' in message || 'error' in message)) {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(appServerError(message.error)));
      else request.resolve(message.result);
      return;
    }
    const method = stringValue(message.method);
    if (!method) return;
    if (id !== undefined) {
      void this.respond(id, serverRequestResult(method));
      return;
    }
    this.notification(method, recordValue(message.params) ?? {});
  }

  private notification(method: string, params: Record<string, unknown>): void {
    if (this.terminal) return;
    const threadId = stringValue(params.threadId);
    const turnId = stringValue(params.turnId) ?? stringValue(recordValue(params.turn)?.id);
    if (threadId && this.threadId && threadId !== this.threadId) return;
    // Goals belong to the thread, and Codex starts their continuation turns itself.
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      this.goalActive = method === 'thread/goal/updated'
        && recordValue(params.goal)?.status === 'active';
      if (this.awaitingGoalTurn && !this.goalActive) this.finishTurn({ status: 'completed' });
      return;
    }
    if (method === 'turn/started') {
      this.cancelRecovery();
      if (turnId) this.turnId = turnId;
      this.awaitingGoalTurn = false;
      return;
    }
    if (turnId && this.turnId && turnId !== this.turnId) return;
    if (method === 'error') {
      log.warn('app-server', 'turn-error', {
        runId: this.runId, threadId: this.threadId, turnId,
        willRetry: params.willRetry,
        codexErrorInfo: recordValue(params.error)?.codexErrorInfo,
      });
      if (isCodexSafetyStop(params.error)) this.finishTurn({status:'failed',error:params.error});
      // willRetry belongs to Codex's native retry loop. Wait for turn/completed.
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = normalizeItem(recordValue(params.item));
      if (item) {
        this.publish(
          this.translator.translate({
            type: method === 'item/started' ? 'item.started' : 'item.completed',
            item,
          }),
        );
      }
      return;
    }
    // OpenAI models stream reasoning summaries; providers without summaries
    // (e.g. DeepSeek) stream the raw reasoning text on the parallel channel.
    // Both are the same private thinking stream, so treat them identically.
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = stringValue(params.delta);
      const itemId = stringValue(params.itemId);
      const partIndex = method === 'item/reasoning/summaryTextDelta'
        ? params.summaryIndex ?? 0
        : params.contentIndex ?? 0;
      if (delta) this.publish([{
        type: 'thinking',
        delta,
        // Keep item/paragraph identity: deltas within a paragraph are not separate messages.
        ...(itemId ? { blockId: JSON.stringify([turnId ?? this.turnId, itemId, partIndex]) } : {}),
      }]);
      return;
    }
    if (method === 'turn/completed') {
      const turn = recordValue(params.turn) ?? {};
      if (turn.status === 'failed' && isCodexTransportFailure(turn.error)) {
        // A failed turn's draft is not a confirmed final answer.
        this.translator.continueTurn();
        if (this.scheduleRecovery(turn)) return;
      }
      if (turn.status === 'completed' && this.goalActive && !this.stopRequested) {
        this.publish(this.translator.continueTurn());
        this.turnId = undefined;
        this.awaitingGoalTurn = true;
        return;
      }
      this.finishTurn(turn);
    }
  }

  private finishTurn(turn: Record<string, unknown>): void {
    this.cancelRecovery();
    const status = this.stopRequested ? 'interrupted' : stringValue(turn.status) ?? 'failed';
    this.terminal = true;
    if (status === 'completed') {
      this.publish(this.translator.translate({ type: 'turn.completed' }));
    } else if (status === 'interrupted') {
      this.publish(this.translator.finish('interrupted'));
    } else {
      this.publish(
        this.translator.translate({
          type: 'turn.failed',
          error: turn.error,
        }),
      );
    }
    this.queue.close();
    this.child.stdin.end();
  }

  private scheduleRecovery(turn: Record<string, unknown>): boolean {
    if (this.stopRequested) return false;
    if (this.recoveryPending) return true;
    const delayMs = TRANSPORT_RECOVERY_DELAYS_MS[this.recoveryAttempts];
    if (delayMs === undefined || !this.threadId || !stringValue(turn.id)) return false;
    const attempt = ++this.recoveryAttempts;
    this.turnId = undefined;
    this.recoveryPending = true;
    log.warn('app-server', 'transport-recovery', {
      runId: this.runId, threadId: this.threadId, turnId: turn.id, attempt, delayMs,
    });
    this.publish([{
      type: 'text', progressId: `${this.runId}:transport-recovery:${attempt}`,
      delta: `连接中断，正在核对已保存记录并恢复当前会话（${attempt}/${TRANSPORT_RECOVERY_DELAYS_MS.length}）。\n\n`,
    }]);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.recoverTurn(turn).catch((error) => {
        if (this.terminal || this.stopRequested) return;
        log.warn('app-server', 'transport-recovery-failed', {
          runId: this.runId, message: errorMessage(error),
        });
        this.finishTurn(turn);
      });
    }, delayMs);
    return true;
  }

  private async readThreadHistory(threadId: string) {
    // Full hydration can stall on large tool output; safety checks need every turn's error, not its items.
    const response = recordValue(await this.request('thread/read', { threadId }));
    const thread = recordValue(response?.thread);
    if (!thread || thread.id !== threadId) throw new Error('Codex 会话历史读取不完整，未启动续跑。');
    const turns: Record<string, unknown>[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      if (this.terminal || this.stopRequested) throw new Error('Codex history inspection interrupted');
      const page = recordValue(await this.request('thread/turns/list', {
        threadId, limit: 100, sortDirection: 'desc', itemsView: 'notLoaded',
        ...(cursor ? { cursor } : {}),
      }));
      if (!Array.isArray(page?.data)) throw new Error('Codex 会话历史分页不完整，未启动续跑。');
      for (const value of page.data) {
        const turn = recordValue(value);
        if (!turn || !stringValue(turn.id) || !['completed', 'interrupted', 'failed', 'inProgress'].includes(String(turn.status))
          || !('error' in turn)) throw new Error('Codex 会话历史轮次不完整，未启动续跑。');
        turns.push(turn);
      }
      if (page.nextCursor === null) break;
      cursor = stringValue(page.nextCursor);
      if (!cursor || cursors.has(cursor)) throw new Error('Codex 会话历史分页游标无效，未启动续跑。');
      cursors.add(cursor);
    } while (cursor);
    return { status: thread.status, turns: turns.reverse() };
  }

  private async recoverTurn(failedTurn: Record<string, unknown>): Promise<void> {
    const thread = await this.readThreadHistory(this.threadId!);
    if (this.terminal || this.stopRequested || !this.recoveryPending) return;
    const blocked = thread.turns.find(turn => isCodexSafetyStop(turn.error));
    if (blocked) {
      this.finishTurn({ status: 'failed', error: blocked.error });
      return;
    }
    const saved = recordValue(thread.turns.at(-1));
    if (!saved || saved.id !== failedTurn.id) {
      throw new Error('transport recovery turn changed');
    }
    if (saved.status === 'inProgress') {
      // A disconnect does not prove termination. Follow the existing active turn.
      this.cancelRecovery();
      this.turnId = stringValue(saved.id);
      return;
    }
    if (saved.status === 'completed') {
      const page = recordValue(await this.request('thread/turns/list', {
        threadId: this.threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary',
      }));
      if (this.terminal || this.stopRequested || !this.recoveryPending) return;
      const latest = recordValue(Array.isArray(page?.data) ? page.data[0] : undefined);
      if (!latest || latest.id !== saved.id || latest.status !== 'completed' || !Array.isArray(latest.items)) {
        throw new Error('transport recovery completed turn changed');
      }
      const final = latest.items.map(recordValue)
        .filter(item => item?.type === 'agentMessage' && item.phase !== 'commentary').at(-1);
      if (final) this.publish(this.translator.translate({ type: 'item.completed', item: normalizeItem(final) }));
      this.cancelRecovery();
      // Reuse normal completion semantics, including native goal continuation.
      this.notification('turn/completed', { threadId: this.threadId, turn: saved });
      return;
    }
    if (saved.status !== 'failed' || !isCodexTransportFailure(saved.error)) {
      this.finishTurn(saved);
      return;
    }
    // Native Codex reports a quiescent failed turn as systemError, not idle.
    // The saved failed turn and its transport error above authorize recovery;
    // neither an active nor an unloaded thread may receive another submission.
    const status = recordValue(thread.status)?.type;
    if (status !== 'idle' && status !== 'systemError') {
      throw new Error('transport recovery thread is not quiescent');
    }
    this.cancelRecovery();
    await this.startTurn([{ type: 'text', text: TRANSPORT_RECOVERY_INPUT }],
      `${this.runId}:transport-recovery:${this.recoveryAttempts}`);
  }

  private cancelRecovery(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryPending = false;
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      void this.write({ jsonrpc: '2.0', id, method, params }).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private notify(method: string, params?: unknown): Promise<void> {
    return this.write(
      params === undefined
        ? { jsonrpc: '2.0', method }
        : { jsonrpc: '2.0', method, params },
    );
  }

  private respond(id: string | number, result: unknown): Promise<void> {
    return this.write(
      result === undefined
        ? {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'unsupported app-server request' },
          }
        : { jsonrpc: '2.0', id, result },
    );
  }

  private write(message: unknown): Promise<void> {
    const next = this.writeTail.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
            reject(new Error('codex app-server stdin is closed'));
            return;
          }
          this.child.stdin.write(`${JSON.stringify(message)}\n`, (error?: Error | null) => {
            if (error) reject(error);
            else resolve();
          });
        }),
    );
    this.writeTail = next.catch(() => undefined);
    return next;
  }

  private publish(events: AgentEvent[]): void {
    for (const event of events) this.queue.push(event);
  }

  private fail(error: unknown): void {
    if (this.terminal) return;
    this.cancelRecovery();
    this.terminal = true;
    this.publish(this.translator.fail(errorMessage(error)));
    this.queue.close();
    this.child.stdin.end();
  }
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value !== undefined) return Promise.resolve({ done: false, value });
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function normalizeItem(item: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!item) return undefined;
  const type = stringValue(item.type);
  if (type === 'agentMessage') {
    return { ...item, type: 'agent_message' };
  }
  if (type === 'commandExecution') {
    return {
      ...item,
      type: 'command_execution',
      aggregated_output: item.aggregatedOutput,
      exit_code: item.exitCode,
    };
  }
  if (type === 'fileChange') {
    return { ...item, type: 'file_change' };
  }
  return item;
}

function serverRequestResult(method: string): unknown {
  if (method === 'currentTime/read') {
    return { currentTimeAt: Math.floor(Date.now() / 1000) };
  }
  if (
    method === 'item/commandExecution/requestApproval' ||
    method === 'item/fileChange/requestApproval'
  ) {
    return { decision: 'decline' };
  }
  if (method === 'item/permissions/requestApproval') {
    return { permissions: {}, scope: 'turn', strictAutoReview: true };
  }
  if (method === 'item/tool/requestUserInput') return { answers: {} };
  if (method === 'item/tool/call') {
    return {
      success: false,
      contentItems: [{ type: 'inputText', text: 'Host dynamic tools are unavailable.' }],
    };
  }
  if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
    return { decision: 'denied' };
  }
  return undefined;
}

function requiredString(value: unknown, label: string, key: string): string {
  const result = stringValue(recordValue(value)?.[key]);
  if (!result) throw new Error(`${label} missing`);
  return result;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function requestIdValue(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function appServerError(value: unknown): string {
  const error = recordValue(value);
  return stringValue(error?.message) ?? JSON.stringify(value);
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function isCodexTransportFailure(value: unknown): boolean {
  const error = recordValue(value);
  const info = error?.codexErrorInfo;
  // Codex 0.159.2 exposes this transport exception as "other". Match only its
  // runtime error prefix, never arbitrary user/agent text or a generic "network" word.
  if (info === 'other') {
    return stringValue(error?.message)?.startsWith('stream disconnected before completion: Transport error:') === true;
  }
  const structured = recordValue(info);
  const detail = recordValue(structured?.httpConnectionFailed
    ?? structured?.responseStreamConnectionFailed ?? structured?.responseStreamDisconnected
    ?? structured?.responseTooManyFailedAttempts);
  if (!detail) return false;
  const status = detail.httpStatusCode;
  return status == null || (typeof status === 'number' && (status < 400 || status === 408 || status >= 500));
}
