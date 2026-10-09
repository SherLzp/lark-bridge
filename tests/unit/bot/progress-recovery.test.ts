import { describe, expect, it, vi } from 'vitest';
import { ProgressRecovery } from '../../../src/bot/progress-recovery';

describe('progress recovery', () => {
  it('creates and edits rich posts so recovery keeps Markdown formatting', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'POST' ? { message_id: 'om_recovery' } : {});
    const recovery = new ProgressRecovery({ request }, 'om_origin', true);
    const markdown = '- **进度**：已处理 `sample.csv`。\n\n[查看说明](https://example.org/guide)';
    try {
      recovery.update(markdown);
      recovery.start('stream interrupted');
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      for (const [, init] of request.mock.calls) {
        const body = JSON.parse(String(init?.body));
        expect(body.msg_type).toBe('post');
        expect(JSON.parse(body.content).zh_cn.content[0][0].tag).toBe('md');
      }
      const update = JSON.parse(JSON.parse(String(request.mock.calls[1]?.[1]?.body)).content);
      expect(update.zh_cn.content[0][0].text).toContain(markdown);
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).reply_in_thread).toBe(true);
      await recovery.finish('done');
    } finally { vi.useRealTimers(); }
  });

  it('recovers lost create/update responses without duplicate messages or deltas', async () => {
    vi.useFakeTimers();
    const uuids = new Set<string>();
    let creates = 0;
    let updates = 0;
    let text = '';
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      const data = JSON.parse(String(init?.body));
      if (init?.method === 'POST') {
        uuids.add(data.uuid);
        if (++creates === 1) throw new TypeError('fetch failed'); // server committed, response lost
        return { message_id: 'om_recovery' };
      }
      text = JSON.parse(data.content).zh_cn.content[0][0].text; // full replace, even when the response is lost
      if (++updates === 1) throw new TypeError('fetch failed');
      return {};
    });
    const recovery = new ProgressRecovery({ request }, 'om_origin', true);
    try {
      recovery.update('last activity 12:00 UTC');
      recovery.start('fetch failed');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(uuids.size).toBe(1);
      expect(creates).toBe(2);
      expect(updates).toBe(2);
      expect(text.match(/last activity/g)).toHaveLength(1);
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).reply_in_thread).toBe(true);
      recovery.update('last activity 12:01 UTC');
      await vi.advanceTimersByTimeAsync(601);
      expect(text).toContain('12:01 UTC');
      await recovery.finish('已完成');
      expect(text).toContain('已完成');
      const count = request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(request).toHaveBeenCalledTimes(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('does not retry explicit permission or validation rejection', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => { throw Object.assign(new Error('HTTP 403'), { retryable: false }); });
    const recovery = new ProgressRecovery({ request }, 'om_origin');
    try {
      recovery.start('failed');
      await vi.advanceTimersByTimeAsync(60_000);
      await recovery.finish('error');
      expect(request).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('coalesces updates during a request and does not overwrite the terminal state', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const snapshots: string[] = [];
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { message_id: 'om_recovery' };
      snapshots.push(JSON.parse(JSON.parse(String(init?.body)).content).zh_cn.content[0][0].text);
      if (snapshots.length === 1) await new Promise<void>(resolve => { release = resolve; });
      return {};
    });
    const recovery = new ProgressRecovery({ request }, 'om_origin');
    try {
      recovery.start('failed');
      await vi.advanceTimersByTimeAsync(1);
      recovery.update('latest');
      const finish = recovery.finish('done');
      release();
      await finish;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]).toContain('已完成');
      expect(snapshots[1]).toContain('latest');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps retrying transport failures with backoff and stops when the task ends', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const recovery = new ProgressRecovery({ request }, 'om_origin');
    try {
      recovery.start('fetch failed');
      await vi.advanceTimersByTimeAsync(60_000);
      const duringRun = request.mock.calls.length;
      // A frozen progress view is the failure mode: keep trying instead of
      // giving up after a few attempts, with the delay growing per attempt.
      expect(duringRun).toBeGreaterThanOrEqual(4);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(request.mock.calls.length).toBeGreaterThan(duringRun);
      recovery.update('new snapshot');
      await recovery.finish('已中断');
      const afterFinish = request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).toHaveBeenCalledTimes(afterFinish);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('continues in a new message when Lark stops accepting edits', async () => {
    vi.useFakeTimers();
    let creates = 0;
    let updates = 0;
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { message_id: `om_recovery_${++creates}` };
      updates += 1;
      if (updates === 1) {
        throw Object.assign(
          new Error('COT HTTP 400 (code=230072 The message has reached the number of times it can be edited.)'),
          { code: 230072, retryable: false },
        );
      }
      return {};
    });
    const recovery = new ProgressRecovery({ request }, 'om_origin');
    try {
      recovery.start('failed');
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(601);
      await vi.advanceTimersByTimeAsync(601);
      expect(creates).toBe(2);
      await recovery.finish('done');
    } finally { vi.useRealTimers(); }
  });

  it('rotates the recovered message before Lark reaches the edit cap', async () => {
    vi.useFakeTimers();
    let creates = 0;
    const request = vi.fn(async (_path: string, init?: RequestInit) => (
      init?.method === 'POST' ? { message_id: `om_recovery_${++creates}` } : {}
    ));
    const recovery = new ProgressRecovery({ request }, 'om_origin');
    try {
      recovery.start('failed');
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 17; i++) {
        recovery.update(`snapshot ${i}`);
        await vi.advanceTimersByTimeAsync(601);
      }
      expect(creates).toBe(2);
      await recovery.finish('done');
    } finally { vi.useRealTimers(); }
  });
});
