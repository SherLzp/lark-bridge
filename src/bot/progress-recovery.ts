import { randomUUID } from 'node:crypto';
import { isMessageAuditReject } from '../core/message-audit';
import { log } from '../core/logger';
import { markdownPost } from '../card/markdown-post';
import { isMessageEditLimit, type CotClient } from './cot';

/**
 * Lark stops accepting edits on one message after roughly twenty updates
 * ("The message has reached the number of times it can be edited", code
 * 230072). Rotate to a fresh reply before that, so a multi-hour run keeps a
 * live progress view instead of a frozen last snapshot.
 */
const MESSAGE_ROTATE_UPDATES = 15;
const MESSAGE_RETRY_DELAYS_MS = [0, 1_000, 3_000, 10_000, 60_000, 300_000];

/** Recover the view, never replay an ambiguously delivered COT delta or agent action. */
export class ProgressRecovery {
  private readonly uuid = randomUUID();
  private messageId: string | undefined;
  private active = false;
  private closing = false;
  private failures = 0;
  private updates = 0;
  private stopRetrying = false;
  private snapshot = '等待下一次执行状态更新。';
  private lastSent: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly client: Pick<CotClient, 'request'>,
    private readonly originMessageId: string,
    private readonly replyInThread = false,
    private readonly onAuditRejected?: () => Promise<void>,
  ) {}

  stopForAudit(): void {
    this.stopRetrying = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  start(reason: string): void {
    if (this.active || this.stopRetrying) return;
    this.active = true;
    log.warn('progress-recovery', 'starting', { reason });
    this.schedule(0);
  }

  update(snapshot: string): void {
    this.snapshot = snapshot;
    if (this.active && this.lastSent !== snapshot) this.schedule(600);
  }

  async finish(status: string): Promise<void> {
    if (!this.active) return;
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
    const label = { done: '已完成', interrupted: '已中断', error: '失败', idle_timeout: '超时', running: '尚未确认结束' }[status] ?? status;
    this.snapshot = `任务状态：${label}。结果请查看单独的结束回复。\n${this.snapshot}`;
    // One bounded final attempt; failure must not hold up the already-sent result.
    if (!this.stopRetrying) await this.flush();
  }

  private schedule(delay: number): void {
    if (this.closing || this.timer || this.running || this.stopRetrying) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
    this.timer.unref();
  }

  private async flush(): Promise<void> {
    if (this.running) return this.running;
    const snapshot = this.snapshot;
    this.running = this.write(snapshot).then(() => {
      this.failures = 0;
      this.lastSent = snapshot;
    }).catch(async (err: unknown) => {
      if (isMessageAuditReject(err)) {
        this.stopForAudit();
        await this.onAuditRejected?.();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (isMessageEditLimit(err)) {
        log.warn('progress-recovery', 'rotate', { reason: 'edit-limit', updates: this.updates, err: message });
        this.messageId = undefined;
        this.updates = 0;
        this.failures = 0;
        return;
      }
      if ((err as { retryable?: boolean } | null)?.retryable === false) {
        // Structural rejection (permission, schema): retrying cannot help.
        this.stopRetrying = true;
        log.warn('progress-recovery', 'exhausted', { err: message });
        return;
      }
      this.failures += 1;
      log.warn('progress-recovery', 'retry', { attempt: this.failures, err: message });
    }).finally(() => {
      this.running = undefined;
      if (this.lastSent !== this.snapshot && !this.stopRetrying) {
        const backoff = MESSAGE_RETRY_DELAYS_MS[Math.min(this.failures, MESSAGE_RETRY_DELAYS_MS.length - 1)]!;
        this.schedule(this.failures ? backoff : 600);
      }
    });
    await this.running;
  }

  private async write(snapshot: string): Promise<void> {
    if (this.messageId && this.updates >= MESSAGE_ROTATE_UPDATES) {
      // Budget reached: continue in a new reply rather than waiting for Lark
      // to reject the edit and freeze the view.
      log.info('progress-recovery', 'rotate', { reason: 'update-budget', updates: this.updates });
      this.messageId = undefined;
      this.updates = 0;
    }
    if (!this.messageId) {
      // The provider deduplicates reply creation by UUID. Keep both UUID and
      // initial body unchanged across retries, including response-loss cases.
      const data = await this.client.request(
        `/open-apis/im/v1/messages/${encodeURIComponent(this.originMessageId)}/reply`, {
          method: 'POST',
          body: JSON.stringify({
            msg_type: 'post', uuid: this.uuid, reply_in_thread: this.replyInThread,
            content: JSON.stringify(markdownPost('原过程消息同步中断，进度将在本消息中接续更新。')),
          }),
        },
      );
      if (typeof data.message_id !== 'string' || !data.message_id) {
        throw new Error('progress recovery reply missing message_id');
      }
      this.messageId = data.message_id;
      this.updates = 0;
    }
    if (this.stopRetrying) return;
    await this.client.request(`/open-apis/im/v1/messages/${encodeURIComponent(this.messageId)}`, {
      method: 'PUT',
      body: JSON.stringify({
        msg_type: 'post',
        content: JSON.stringify(markdownPost(`进度接续（原过程消息不再更新）\n\n${snapshot}`)),
      }),
    });
    this.updates += 1;
    log.info('progress-recovery', 'synced', { messageId: this.messageId, updates: this.updates });
  }
}
