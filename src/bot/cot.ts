import type { AgentEvent } from '../agent/types';
import type { CotMessagesMode, TenantBrand } from '../config/schema';
import { log } from '../core/logger';
import { toolHeaderText } from '../card/tool-render';
import { markdownPost } from '../card/markdown-post';
import { isMessageAuditReject } from '../core/message-audit';
import type { RunState } from '../card/run-state';

const ENDPOINTS: Record<TenantBrand, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

const COT_UPDATE_THROTTLE_MS = 600;
/**
 * Lark rejects a message_cot update carrying more than 50 events with
 * `99992402 field validation failed`, and a rejected batch disables the bubble
 * for the rest of the run. Token-level reasoning streams (DeepSeek emits tens
 * of deltas per second) reach that cap inside one throttle window.
 */
const COT_EVENTS_PER_CALL = 40;
const COT_EVENT_CONTENT_MAX_BYTES = 900;
const COT_EVENT_TEXT_MAX_BYTES = 700;
const COT_BOUNDED_TEXT_FIELDS = new Set(['query', 'delta', 'title', 'content', 'message']);
// Bounds every CoT HTTP call. Without it a hung message_cot endpoint pins
// start() — which runs before any agent event is drained and before the
// plain-reply fallback — to undici's ~300s default.
const COT_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Lark stops accepting edits on a single message ("The message has reached the
 * number of times it can be edited", code 230072) and a stale bubble cannot be
 * revived — a long run then keeps working with a panel frozen at whatever it
 * showed last. Publish into a fresh bubble instead of letting one message
 * absorb an entire multi-hour run, and rotate immediately if Lark says the
 * bubble is done.
 */
const COT_BUBBLE_ROTATE_MS = 30 * 60 * 1000;
/** Counters for the next "why did the panel stop" investigation. */
const COT_HEARTBEAT_MS = 10 * 60 * 1000;
/**
 * Transport failures are not terminal: a connect timeout must not silence the
 * panel for the rest of the run. Replay the batch (a request that never
 * connected cannot have been applied), then drop it and continue.
 */
const COT_UPDATE_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
const LARK_MESSAGE_EDIT_LIMIT_CODE = 230072;

/** True when Lark refuses further edits on this message (edit-count cap). */
export function isMessageEditLimit(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === LARK_MESSAGE_EDIT_LIMIT_CODE) return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return new RegExp(`code=${LARK_MESSAGE_EDIT_LIMIT_CODE}\\b|reached the number of times it can be edited`).test(message);
}

/** True when retrying the same call can plausibly succeed. */
function isTransportFailure(err: unknown): boolean {
  const retryable = (err as { retryable?: unknown } | null)?.retryable;
  return retryable === true
    || ['UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']
      .includes(String((err as { cause?: { code?: unknown } } | null)?.cause?.code ?? ''));
}

export class CotClient {
  private readonly baseUrl: string;
  private readonly appId: string;
  private readonly appSecret: string;
  private token: string | undefined;
  private tokenExpiresAt = 0;

  constructor(opts: { tenant: TenantBrand; appId: string; appSecret: string }) {
    this.baseUrl = ENDPOINTS[opts.tenant];
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
  }

  async tenantToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.tokenExpiresAt - now > 60_000) return this.token;
    const resp = await fetch(`${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      signal: AbortSignal.timeout(COT_REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) throw Object.assign(new Error(`tenant token HTTP ${resp.status}`), {
      retryable: resp.status === 429 || resp.status >= 500,
    });
    const data = await resp.json() as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (data.code !== 0 || !data.tenant_access_token) {
      throw Object.assign(new Error(`tenant token failed: code=${data.code ?? '?'} msg=${data.msg ?? '<no msg>'}`), { retryable: false });
    }
    this.token = data.tenant_access_token;
    const expireSeconds = typeof data.expire === 'number' ? data.expire : 7200;
    this.tokenExpiresAt = now + Math.max(60, expireSeconds - 60) * 1000;
    return this.token;
  }

  async request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const token = await this.tenantToken();
    const resp = await fetch(`${this.baseUrl}${path}`, {
      signal: AbortSignal.timeout(COT_REQUEST_TIMEOUT_MS),
      ...init,
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        Authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
    });
    const text = await resp.text();
    if (cotFailureCode(text) === 230028 || (!resp.ok && isMessageAuditReject(new Error(cotFailureDetail(text))))) {
      throw Object.assign(new Error('Lark rejected this message during content audit'), { code: 230028, retryable: false });
    }
    if (!resp.ok) {
      // The body carries the server's own code/msg; without it a rejected
      // batch is an opaque "HTTP 400" that cannot be diagnosed from logs.
      throw Object.assign(new Error(`COT HTTP ${resp.status}${cotFailureDetail(text)}`), {
        retryable: resp.status === 429 || resp.status >= 500,
        code: cotFailureCode(text),
      });
    }
    if (!text) return {};
    const data = JSON.parse(text) as { code?: number; msg?: string; data?: Record<string, unknown> } & Record<string, unknown>;
    if (data.code !== undefined && data.code !== 0) {
      throw Object.assign(new Error(`COT API failed: code=${data.code} msg=${data.msg ?? '<no msg>'}`), {
        retryable: false,
        code: data.code,
      });
    }
    return data.data ?? data;
  }

  async create(chatId: string, originMessageId?: string): Promise<Record<string, unknown>> {
    // message_cot only accepts receive_id_type=chat_id. thread_id is NOT a
    // valid receive type for this endpoint (it exists only on the forward
    // APIs) — addressing the create to an omt_* thread id is rejected with
    // code=10002 "Bot/User can NOT be out of the chat" (the backend tries to
    // resolve the omt_* id as a chat the bot belongs to and finds none).
    //
    // Placement inside a topic is instead governed by origin_message_id: the
    // bubble inherits the topic of the message it originates from. Passing an
    // in-topic message id keeps the bubble in the topic; the topic's root
    // (首楼) message has no thread of its own, so a bubble originated from it
    // lands at the group top level. Callers pick origin_message_id
    // accordingly.
    return this.request('/open-apis/im/v1/message_cot?receive_id_type=chat_id', {
      method: 'POST',
      body: JSON.stringify({
        receive_id: chatId,
        ...(originMessageId ? { origin_message_id: originMessageId } : {}),
      }),
    });
  }

  async update(ref: CotRef, events: readonly CotEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.request('/open-apis/im/v1/message_cot', {
      method: 'PUT',
      body: JSON.stringify({
        cot_id: ref.cotId,
        message_id: ref.messageId,
        events,
      }),
    });
  }

  async complete(ref: CotRef, reason: string): Promise<void> {
    const cotId = encodeURIComponent(ref.cotId);
    const messageId = encodeURIComponent(ref.messageId);
    await this.request(`/open-apis/im/v1/message_cot/complete/${cotId}?message_id=${messageId}&reason=${reason}`, {
      method: 'POST',
      body: '',
    });
  }

  async announceContinuation(originMessageId: string, ref: CotRef, replyInThread: boolean): Promise<void> {
    const receipt = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(originMessageId)}/reply`, {
      method: 'POST',
      body: JSON.stringify({
        msg_type: 'post', uuid: `cot-continued-${ref.cotId}`, reply_in_thread: replyInThread,
        content: JSON.stringify(markdownPost('**任务仍在继续，尚未完成。**\n过程面板已分段，请查看新的进度面板。旧面板的“任务已完成”仅表示该展示分段关闭；实际任务结果会另行回复。')),
      }),
    });
    if (!stringValue(receipt.message_id)) throw new Error('continuation reply missing message_id');
  }
}

interface CotRef {
  cotId: string;
  messageId: string;
}

interface CotEvent {
  event_type: string;
  content: string;
  timestamp: number;
}

export class CotPublisher {
  private readonly client: Pick<CotClient, 'create' | 'update' | 'complete' | 'announceContinuation'>;
  private readonly replyInThread: boolean;
  readonly chatId: string;
  readonly originMessageId: string;
  readonly runId: string;
  readonly scope: string;
  readonly inputPreview: string;
  ref: CotRef | undefined;
  disabled = false;
  degradedReason: string | undefined;
  // An actual update carried authored content; bubble creation/completion did not.
  contentAuditBlocked = false;
  private buffer: CotEvent[] = [];
  private flushing: Promise<void> | undefined;
  private finishing = false;
  private timer: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private lastTimestamp = 0;
  private bubbleStartedAt = 0;
  private bubbleUpdates = 0;
  private bubbleEvents = 0;
  private retryIndex = 0;
  private retryAt = 0;
  private readonly onAuditRejected?: () => Promise<void>;
  private readonly onDegraded?: (reason: string) => void;

  constructor(opts: {
    client: Pick<CotClient, 'create' | 'update' | 'complete' | 'announceContinuation'>;
    chatId: string;
    originMessageId: string;
    runId: string;
    scope: string;
    inputPreview: string;
    replyInThread?: boolean;
    onDegraded?: (reason: string) => void;
    onAuditRejected?: () => Promise<void>;
  }) {
    this.client = opts.client;
    this.chatId = opts.chatId;
    this.originMessageId = opts.originMessageId;
    this.runId = opts.runId;
    this.scope = opts.scope;
    this.inputPreview = opts.inputPreview;
    this.replyInThread = opts.replyInThread ?? false;
    this.onDegraded = opts.onDegraded;
    this.onAuditRejected = opts.onAuditRejected;
  }

  private async stopForAudit(contentBlocked = false): Promise<void> {
    this.disabled = true;
    this.degradedReason = 'content_audit_rejected';
    this.contentAuditBlocked ||= contentBlocked;
    this.buffer.length = 0;
    await this.onAuditRejected?.();
  }

  async start(): Promise<void> {
    if (!(await this.openBubble())) return;
    this.enqueue('RUN_STARTED', {
      threadId: this.scope,
      runId: this.runId,
      input: { query: this.inputPreview },
    });
    this.enqueue('STEP_STARTED', {
      stepId: `step-execution-${this.runId}`,
      stepName: '执行中',
    });
    this.heartbeat = setInterval(() => {
      log.info('cot', 'heartbeat', {
        updates: this.bubbleUpdates,
        events: this.bubbleEvents,
        buffered: this.buffer.length,
        bubbleAgeMs: Date.now() - this.bubbleStartedAt,
        inFlight: Boolean(this.flushing),
        disabled: this.disabled,
      });
    }, COT_HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  /**
   * Single chat_id-addressed create. In topics the bubble follows
   * originMessageId's thread (see CotClient.create); the caller passes an
   * in-topic origin so it lands in the topic. On any failure we disable CoT and
   * let the caller fall back to a plain reply — never retry, since a create
   * that failed after committing server-side would leave a duplicate bubble
   * spinning forever.
   */
  private async openBubble(): Promise<CotRef | undefined> {
    let created: Record<string, unknown>;
    try {
      created = await this.client.create(this.chatId, this.originMessageId);
    } catch (err) {
      this.disabled = true;
      if (isMessageAuditReject(err)) {
        await this.stopForAudit();
        return undefined;
      }
      log.warn('cot', 'create-failed', { err: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
    const cotId = stringValue(created.cot_id ?? created.cotId);
    const messageId = stringValue(created.message_id ?? created.messageId);
    if (!cotId || !messageId) {
      this.disabled = true;
      log.warn('cot', 'create-failed', {
        err: `CreateCOT missing ids: ${JSON.stringify(created).slice(0, 200)}`,
      });
      return undefined;
    }
    this.ref = { cotId, messageId };
    this.bubbleStartedAt = Date.now();
    this.bubbleUpdates = 0;
    this.bubbleEvents = 0;
    log.info('cot', 'created', { cotId, messageId });
    return this.ref;
  }

  /**
   * Continue publishing in a fresh bubble: Lark's per-message edit cap ends the
   * life of any single bubble, and a run must not go silent because of it.
   */
  private async rotate(reason: string): Promise<boolean> {
    const previous = this.ref;
    const created = await this.openBubble();
    if (!created) {
      // Keep the old bubble addressable so finish() can still close it; an
      // abandoned bubble keeps Lark's spinner and cancel affordance forever.
      this.ref = previous;
      return false;
    }
    if (!this.finishing) {
      const pending = this.buffer.splice(0);
      this.enqueue('RUN_STARTED', { threadId: this.scope, runId: this.runId });
      this.enqueue('STEP_STARTED', {
        stepId: `step-execution-${this.runId}`, stepName: '任务继续中',
      });
      for (const event of pending) this.buffer.push({ ...event, timestamp: this.nextTimestamp() });
      try {
        await this.client.announceContinuation(this.originMessageId, created, this.replyInThread);
      } catch (err) {
        log.warn('cot', 'continuation-notice-failed', { err: cotErrorReason(err) });
        this.onDegraded?.('continuation notice failed');
      }
    }
    // The superseded bubble must be closed explicitly: Lark renders an
    // uncompleted COT as still running, so the old segment would keep showing
    // "thinking" with a cancel button that no longer belongs to this run.
    await this.completeBubble(previous, 'done');
    log.warn('cot', 'rotated', {
      reason,
      from: previous?.cotId,
      to: created.cotId,
    });
    return true;
  }

  /** Best-effort close; a bubble Lark already closed is not an error. */
  private async completeBubble(ref: CotRef | undefined, reason: string): Promise<void> {
    if (!ref) return;
    try {
      await this.client.complete(ref, reason);
    } catch (err) {
      const message = cotErrorReason(err);
      if (/already in terminal status/.test(message)) return;
      log.warn('cot', 'complete-failed', { err: message, cotId: ref.cotId });
    }
  }

  enqueue(eventType: string, content: unknown): void {
    if (this.disabled || !this.ref) return;
    if (this.mergeIntoPending(eventType, content)) return;
    const serialized = serializeCotContent(content);
    if (!serialized) {
      log.warn('cot', 'event-skipped', { eventType, reason: 'content-too-long' });
      return;
    }
    this.buffer.push({
      event_type: eventType,
      content: serialized,
      timestamp: this.nextTimestamp(),
    });
    this.scheduleFlush();
  }

  /**
   * The bubble orders events by timestamp, and a burst (token-level provider
   * streams) shares one millisecond — ties then permute the text into
   * fragments. Keep every stamp strictly increasing so the order is total.
   */
  private nextTimestamp(): number {
    this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1);
    return this.lastTimestamp;
  }

  /**
   * Fold a consecutive delta into the previous event when it is the same
   * stream: one append per flush beats hundreds of token-sized appends, and
   * there is nothing to interleave between them.
   */
  private mergeIntoPending(eventType: string, content: unknown): boolean {
    const last = this.buffer[this.buffer.length - 1];
    if (!last || last.event_type !== eventType) return false;
    const previous = parseDeltaStream(last.content);
    const incoming = deltaStream(content);
    if (!previous || !incoming || previous.key !== incoming.key) return false;
    if (!incoming.delta) return false;
    const delta = previous.delta + incoming.delta;
    if (Buffer.byteLength(delta, 'utf8') > COT_EVENT_TEXT_MAX_BYTES) return false;
    const serialized = serializeCotContent({ ...incoming.rest, delta });
    if (!serialized) return false;
    this.buffer[this.buffer.length - 1] = {
      event_type: eventType,
      content: serialized,
      timestamp: this.nextTimestamp(),
    };
    return true;
  }

  async finish(reason: string): Promise<void> {
    this.finishing = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    await this.flush();
    if (!this.ref) return;
    if (this.disabled) {
      if (this.degradedReason === 'content_audit_rejected') await this.completeBubble(this.ref, 'error');
      return;
    }
    try {
      await this.client.complete(this.ref, reason);
      log.info('cot', 'completed', { cotId: this.ref.cotId, reason });
    } catch (err) {
      this.disabled = true;
      if (isMessageAuditReject(err)) {
        await this.stopForAudit();
        return;
      }
      this.degradedReason = cotErrorReason(err);
      log.warn('cot', 'complete-failed', { err: this.degradedReason });
      this.onDegraded?.(this.degradedReason);
    }
  }

  private scheduleFlush(): void {
    if (this.timer || this.flushing) return;
    const wait = Math.max(COT_UPDATE_THROTTLE_MS, this.retryAt - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, wait);
  }

  private async flush(): Promise<void> {
    if (this.disabled || !this.ref) return;
    if (this.flushing) {
      await this.flushing;
      if (this.buffer.length > 0 && !this.disabled) await this.flush();
      return;
    }
    if (this.buffer.length === 0) return;
    let events: CotEvent[] = [];
    this.flushing = (async () => {
      if (!this.finishing && this.bubbleStartedAt && Date.now() - this.bubbleStartedAt >= COT_BUBBLE_ROTATE_MS) {
        if (!(await this.rotate('age-limit'))) {
          this.disabled = true;
          if (this.degradedReason !== 'content_audit_rejected') this.onDegraded?.(this.degradedReason ?? 'bubble rotation failed');
          return;
        }
      }
      events = this.buffer.splice(0);
      const ref = this.ref!;
      for (let sent = 0; sent < events.length; sent += COT_EVENTS_PER_CALL) {
        const batch = events.slice(sent, sent + COT_EVENTS_PER_CALL);
        await this.client.update(ref, batch);
        const titles = batch.flatMap(evt => {
          if (evt.event_type !== 'TEXT_MESSAGE_CONTENT') return [];
          const id = stringValue(JSON.parse(evt.content).messageId);
          return id?.startsWith('activity-') ? [id] : [];
        });
        if (titles.length) log.info('cot', 'activity-published', {
          messageId: ref.messageId, titles: titles.length,
          authored: titles.filter(id => id.startsWith('activity-agent-')).length,
        });
      }
    })()
      .then(() => {
        this.bubbleUpdates += Math.ceil(events.length / COT_EVENTS_PER_CALL);
        this.bubbleEvents += events.length;
        this.retryIndex = 0;
        this.retryAt = 0;
      })
      .catch(async (err: unknown) => {
        if (isMessageAuditReject(err)) {
          await this.stopForAudit(true);
          return; // A different progress surface must not replay this batch.
        }
        const reason = cotErrorReason(err);
        if (isMessageEditLimit(err)) {
          log.warn('cot', 'edit-limit', { err: reason, updates: this.bubbleUpdates });
          if (this.finishing) return; // Completion closes the existing panel; no false continuation notice.
          this.buffer.unshift(...events);
          if (await this.rotate('edit-limit')) return;
          this.disabled = true;
          if (this.degradedReason !== 'content_audit_rejected') {
            this.degradedReason = reason;
            this.onDegraded?.(reason);
          }
          return;
        }
        if (isTransportFailure(err) && this.retryIndex < COT_UPDATE_RETRY_DELAYS_MS.length) {
          const delayMs = COT_UPDATE_RETRY_DELAYS_MS[this.retryIndex]!;
          this.retryIndex += 1;
          this.retryAt = Date.now() + delayMs;
          this.buffer.unshift(...events);
          log.warn('cot', 'update-retry', { err: reason, attempt: this.retryIndex, delayMs });
          return;
        }
        if (isTransportFailure(err)) {
          // Bounded retries spent: drop this batch and keep the panel alive for
          // every later event instead of disabling it for the rest of the run.
          this.retryIndex = 0;
          this.retryAt = 0;
          log.warn('cot', 'update-dropped', { err: reason, events: events.length });
          return;
        }
        this.disabled = true;
        this.degradedReason = reason;
        log.warn('cot', 'update-failed', { err: reason });
        this.onDegraded?.(reason);
      })
      .finally(() => {
        this.flushing = undefined;
        if (this.buffer.length > 0 && !this.disabled) this.scheduleFlush();
      });
    await this.flushing;
  }
}

export function finalAnswerOnlyState(state: RunState): RunState {
  return {
    ...state,
    blocks: state.finalText
      ? [{ kind: 'text', content: state.finalText, streaming: false }]
      : state.blocks.filter((b) => b.kind === 'text'),
    reasoning: { content: '', active: false },
    footer: null,
  };
}

export async function consumeCotEvents(
  events: AsyncIterable<AgentEvent>,
  publisher: CotPublisher,
  opts: { detail: CotMessagesMode; showTools?: boolean; onStatus?: (snapshot: string) => void },
): Promise<void> {
  let reasoningOpen = false;
  let initialStepOpen = true;
  let textStepOpen = false;
  let textMessageOpen = false;
  let textMessageIndex = 0;
  let textMessageId: string | undefined;
  const toolBrief = new Map<string, { name: string; input: unknown }>();
  let reasoningMessageId: string | undefined;
  let reasoningMessageIndex = 0;
  let reasoningBlockId: string | undefined;
  let latestProgress = '';
  const textStep = { stepId: `step-process-${publisher.runId}`, stepName: '执行进度' };

  function closeStatus(): void {
    if (!initialStepOpen) return;
    initialStepOpen = false;
    publisher.enqueue('STEP_FINISHED', {stepId: `step-execution-${publisher.runId}`, stepName: '执行中'});
  }

  function closeTextStep(): void {
    if (textStepOpen) publisher.enqueue('STEP_FINISHED', textStep);
    textStepOpen = false;
  }

  try {
    opts.onStatus?.('执行中。');
    for await (const event of events) {
      if (event.type === 'progress' && opts.showTools !== false) continue;
      const evt: AgentEvent = event.type === 'progress' ? { type: 'text', delta: `${event.delta}\n` } : event;
      if (evt.type === 'system' || evt.type === 'usage') continue;
      // Keep the pre-quiet-mode framing: end the initial step before agent content.
      closeStatus();
      if (evt.type === 'thinking') {
        closeTextIfNeeded();
        if (opts.detail !== 'detailed') continue;
        if (reasoningOpen && evt.blockId !== reasoningBlockId) closeReasoningIfNeeded();
        if (!reasoningOpen) {
          reasoningOpen = true;
          reasoningBlockId = evt.blockId;
          reasoningMessageId = `reasoning-${publisher.runId}-${++reasoningMessageIndex}`;
          publisher.enqueue('REASONING_START', { messageId: reasoningMessageId });
          publisher.enqueue('REASONING_MESSAGE_START', {
            messageId: reasoningMessageId,
            role: 'reasoning',
          });
        }
        publisher.enqueue('REASONING_MESSAGE_CONTENT', {
          messageId: reasoningMessageId,
          delta: evt.delta,
        });
        continue;
      }
      if (evt.type === 'tool_use') {
        closeReasoningIfNeeded();
        closeTextIfNeeded();
        if (opts.showTools === false) continue;
        toolBrief.set(evt.id, { name: evt.name, input: evt.input });
        const toolCallId = evt.id;
        const detailed = opts.detail === 'detailed';
        const showSummary = opts.detail === 'brief' || detailed;
        const title = showSummary ? cotBriefToolTitle(evt.name, evt.input, 'running') : '正在调用工具';
        publisher.enqueue('TOOL_CALL_START', {
          toolCallId,
          icon: showSummary ? cotToolIcon(evt.name) : 'default',
          title,
          toolCallName: showSummary ? evt.name : 'tool',
        });
        if (detailed && evt.input !== undefined) {
          publisher.enqueue('TOOL_CALL_ARGS', {
            toolCallId,
            delta: JSON.stringify(evt.input),
          });
        }
        publisher.enqueue('TOOL_CALL_END', { toolCallId });
        continue;
      }
      if (evt.type === 'tool_result') {
        if (opts.showTools === false) continue;
        const brief = toolBrief.get(evt.id);
        toolBrief.delete(evt.id);
        const detailed = opts.detail === 'detailed';
        publisher.enqueue('TOOL_CALL_RESULT', {
          messageId: `tool-result-${evt.id}`,
          toolCallId: evt.id,
          role: 'tool',
          content: detailed
            ? evt.output ?? ''
            : brief
              ? cotBriefToolTitle(brief.name, brief.input, evt.isError ? 'error' : 'done')
              : '工具调用已完成',
        });
        continue;
      }
      if (evt.type === 'text' || evt.type === 'activity') {
        // A panel-only note is its own complete block, separate from
        // commentary and from tools even when detailed display is disabled.
        if (evt.type === 'activity') closeTextIfNeeded();
        const delta = evt.type === 'activity'
          ? `${[evt.title, evt.detail].filter(Boolean).join('\n').replace(/[\\*_`[\]<>]/gu, '\\$&')}\n`
          : evt.delta;
        latestProgress = ((textMessageOpen ? latestProgress : '') + delta).slice(-1500);
        opts.onStatus?.(`执行中。\n\n${latestProgress}`);
        closeReasoningIfNeeded();
        if (!textStepOpen) {
          textStepOpen = true;
          publisher.enqueue('STEP_STARTED', textStep);
        }
        if (!textMessageOpen) {
          textMessageOpen = true;
          const prefix = evt.type === 'activity' ? `activity-${evt.source}` : 'text';
          textMessageId = `${prefix}-${publisher.runId}-${++textMessageIndex}`;
          publisher.enqueue('TEXT_MESSAGE_START', { messageId: textMessageId, role: 'assistant' });
        }
        publisher.enqueue('TEXT_MESSAGE_CONTENT', {
          messageId: textMessageId,
          delta,
        });
        if (evt.type === 'activity') closeTextIfNeeded();
        continue;
      }
      if (evt.type === 'final_text') continue;
      if (evt.type === 'done' || evt.type === 'error') {
        closeStatus();
        closeReasoningIfNeeded();
        closeTextIfNeeded();
        closeTextStep();
        if (evt.type === 'error') {
          publisher.enqueue('RUN_ERROR', { message: evt.message, code: evt.terminationReason ?? 'error' });
          await publisher.finish('error');
        } else {
          const status = evt.terminationReason === 'normal' ? 'done' : evt.terminationReason ?? 'done';
          publisher.enqueue('RUN_FINISHED', {
            threadId: publisher.scope,
            runId: publisher.runId,
            status,
          });
          await publisher.finish(status === 'done' ? 'done' : 'error');
        }
        return;
      }
    }
    closeReasoningIfNeeded();
    closeTextIfNeeded();
    closeTextStep();
    closeStatus();
    publisher.enqueue('RUN_ERROR', {message: '执行流已结束，但未收到任务结束确认。', code: 'missing_terminal'});
    await publisher.finish('error');
  } catch (err) {
    closeStatus();
    closeReasoningIfNeeded();
    closeTextIfNeeded();
    closeTextStep();
    log.warn('cot', 'consume-failed', { err: err instanceof Error ? err.message : String(err) });
    publisher.enqueue('RUN_ERROR', {message: '执行事件流中断，任务未确认完成。', code: 'stream_error'});
    await publisher.finish('error');
  }

  function closeReasoningIfNeeded(): void {
    if (!reasoningOpen) return;
    reasoningOpen = false;
    publisher.enqueue('REASONING_MESSAGE_END', { messageId: reasoningMessageId });
    publisher.enqueue('REASONING_END', { messageId: reasoningMessageId });
  }

  function closeTextIfNeeded(): void {
    if (!textMessageOpen || !textMessageId) return;
    publisher.enqueue('TEXT_MESSAGE_END', { messageId: textMessageId });
    textMessageOpen = false;
    textMessageId = undefined;
  }
}

export function cotBriefToolTitle(
  name: string,
  input: unknown,
  status: 'running' | 'done' | 'error' = 'running',
): string {
  return toolHeaderText({ id: 'cot-tool', name, input, status }).replace(/\*\*/g, '');
}

function cotToolIcon(name: string): string {
  const lower = String(name ?? '').toLowerCase();
  if (lower.includes('search') || lower.includes('grep') || lower.includes('rg')) return 'search';
  if (lower.includes('read')) return 'read';
  if (lower.includes('write') || lower.includes('edit')) return 'write';
  if (lower.includes('doc')) return 'doc';
  if (lower.includes('calendar')) return 'calendar';
  if (lower.includes('task')) return 'task';
  if (lower.includes('command') || lower.includes('bash')) return 'bash';
  return 'default';
}

function serializeCotContent(content: unknown): string | undefined {
  const serialized = JSON.stringify(content, (key, value) =>
    typeof value === 'string' && COT_BOUNDED_TEXT_FIELDS.has(key)
      ? truncateUtf8(value, COT_EVENT_TEXT_MAX_BYTES)
      : value,
  );
  return Buffer.byteLength(serialized, 'utf8') <= COT_EVENT_CONTENT_MAX_BYTES
    ? serialized
    : undefined;
}

/**
 * A delta event plus the identity of the stream it belongs to (everything
 * except the text itself), or undefined when this content is not foldable.
 */
function deltaStream(content: unknown): { key: string; rest: Record<string, unknown>; delta: string } | undefined {
  if (!content || typeof content !== 'object') return undefined;
  const { delta, ...rest } = content as Record<string, unknown>;
  if (typeof delta !== 'string') return undefined;
  const identity = Object.entries(rest).filter(([, value]) => value !== undefined);
  if (identity.length === 0) return undefined;
  const key = JSON.stringify(identity.sort(([a], [b]) => a.localeCompare(b)));
  return { key, rest, delta };
}

function parseDeltaStream(serialized: string): { key: string; rest: Record<string, unknown>; delta: string } | undefined {
  try {
    return deltaStream(JSON.parse(serialized) as unknown);
  } catch {
    return undefined;
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffix = '…';
  const budget = maxBytes - Buffer.byteLength(suffix, 'utf8');
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > budget) break;
    result += character;
    bytes += size;
  }
  return result + suffix;
}

function cotFailureDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as { code?: number; msg?: string; message?: string };
    const detail = [
      parsed.code !== undefined ? `code=${parsed.code}` : undefined,
      parsed.msg ?? parsed.message,
    ].filter(Boolean).join(' ');
    return detail ? ` (${detail.slice(0, 200)})` : '';
  } catch {
    const trimmed = body.trim().slice(0, 200);
    return trimmed ? ` (${trimmed})` : '';
  }
}

/** Lark reports some rejections as HTTP 400 with the real code in the body. */
function cotFailureCode(body: string): number | undefined {
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed.code === 'number' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function cotErrorReason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${err.message} (${code})` : err.message;
}
