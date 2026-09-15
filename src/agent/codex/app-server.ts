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

  run(options: AgentRunOptions): AgentRun {
    if (!options.cwd) throw new Error('cwd is required for CodexAppServerAdapter.run');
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
  readonly followUpMode = 'interrupt' as const;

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
        }
        this.queue.close();
        stdout.close();
        resolve();
      });
    });
    this.ready = this.start().catch((error) => this.fail(error));
  }

  steer(prompt: string): Promise<boolean> {
    const result = this.steerTail.then(() => this.sendSteer(prompt));
    this.steerTail = result.then(() => undefined);
    return result;
  }

  private async sendSteer(prompt: string): Promise<boolean> {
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
          input: [{ type: 'text', text: prompt }],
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
      const response = recordValue(await this.request('thread/read', {
        threadId: this.options.threadId, includeTurns: true,
      }));
      const history = recordValue(response?.thread);
      if (!history || !Array.isArray(history.turns)) {
        throw new Error('Codex 会话历史读取不完整，未启动续跑。');
      }
      const blocked = history.turns.map(recordValue).find(turn => isCodexSafetyStop(turn?.error));
      if (blocked) {
        this.threadId = this.options.threadId;
        this.publish(this.translator.translate({type:'thread.started',thread_id:this.threadId}));
        this.finishTurn({status:'failed',error:blocked.error});
        return;
      }
    }
    const thread = this.options.threadId
      ? await this.request('thread/resume', this.threadParams(this.options.threadId))
      : await this.request('thread/start', this.threadParams());
    const selected = recordValue(thread);
    if (this.options.modelProvider && (selected?.modelProvider !== this.options.modelProvider
      || selected?.model !== this.options.model
      || (this.options.reasoningEffort && selected?.reasoningEffort !== this.options.reasoningEffort))) {
      throw new Error('Codex selected a different provider/model/effort; refusing fallback');
    }
    log.info('app-server', 'model-selected', {
      model: selected?.model, modelProvider: selected?.modelProvider, reasoningEffort: selected?.reasoningEffort,
    });
    this.threadId = requiredString(recordValue(thread)?.thread, 'thread.id', 'id');
    this.publish(
      this.translator.translate({ type: 'thread.started', thread_id: this.threadId }),
    );

    const turn = recordValue(
      await this.request('turn/start', {
        threadId: this.threadId,
        clientUserMessageId: this.runId,
        input: [
          {
            type: 'text',
            text: prefixBridgeSystemPrompt(this.options.prompt, this.botIdentity),
          },
          ...(this.options.images ?? []).map((path) => ({ type: 'localImage', path })),
        ],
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
    if (!this.terminal && !this.awaitingGoalTurn) this.turnId ??= startedTurnId;
  }

  private threadParams(threadId?: string): Record<string, unknown> {
    return {
      ...(this.options.modelProvider ? { modelProvider: this.options.modelProvider } : {}),
      ...(this.options.reasoningEffort ? { config: { model_reasoning_effort: this.options.reasoningEffort } } : {}),
      ...(threadId ? { threadId } : {}),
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
      if (turnId) this.turnId = turnId;
      this.awaitingGoalTurn = false;
      return;
    }
    if (turnId && this.turnId && turnId !== this.turnId) return;
    if (method === 'error' && isCodexSafetyStop(params.error)) {
      this.finishTurn({status:'failed',error:params.error});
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
