import { randomUUID } from 'node:crypto';
import { log } from '../core/logger';
import type { CotClient } from './cot';

/** Recover the view, never replay an ambiguously delivered COT delta or agent action. */
export class ProgressRecovery {
  private readonly uuid = randomUUID();
  private messageId: string | undefined;
  private active = false;
  private closing = false;
  private failures = 0;
  private snapshot = '等待下一次执行状态更新。';
  private lastSent: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly client: Pick<CotClient, 'request'>,
    private readonly originMessageId: string,
    private readonly replyInThread = false,
  ) {}

  start(reason: string): void {
    if (this.active) return;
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
    if (this.failures < 4) await this.flush();
  }

  private schedule(delay: number): void {
    if (this.closing || this.timer || this.running || this.failures >= 4) return;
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
    }).catch((err: unknown) => {
      this.failures = (err as { retryable?: boolean } | null)?.retryable === false ? 4 : this.failures + 1;
      log.warn('progress-recovery', this.failures >= 4 ? 'exhausted' : 'retry', {
        attempt: this.failures,
        err: err instanceof Error ? err.message : String(err),
      });
    }).finally(() => {
      this.running = undefined;
      if (this.lastSent !== this.snapshot) {
        this.schedule(this.failures ? [0, 1_000, 3_000, 10_000][this.failures] ?? 10_000 : 600);
      }
    });
    await this.running;
  }

  private async write(snapshot: string): Promise<void> {
    if (!this.messageId) {
      // The provider deduplicates reply creation by UUID. Keep both UUID and
      // initial body unchanged across retries, including response-loss cases.
      const data = await this.client.request(
        `/open-apis/im/v1/messages/${encodeURIComponent(this.originMessageId)}/reply`, {
          method: 'POST',
          body: JSON.stringify({
            msg_type: 'text', uuid: this.uuid, reply_in_thread: this.replyInThread,
            content: JSON.stringify({ text: '原过程消息同步中断，进度将在本消息中接续更新。' }),
          }),
        },
      );
      if (typeof data.message_id !== 'string' || !data.message_id) {
        throw new Error('progress recovery reply missing message_id');
      }
      this.messageId = data.message_id;
    }
    await this.client.request(`/open-apis/im/v1/messages/${encodeURIComponent(this.messageId)}`, {
      method: 'PUT',
      body: JSON.stringify({
        msg_type: 'text',
        content: JSON.stringify({ text: `进度接续（原过程消息不再更新）\n${snapshot}` }),
      }),
    });
    log.info('progress-recovery', 'synced', { messageId: this.messageId });
  }
}
