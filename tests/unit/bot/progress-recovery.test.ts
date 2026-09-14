import { describe, expect, it, vi } from 'vitest';
import { ProgressRecovery } from '../../../src/bot/progress-recovery';

describe('progress recovery', () => {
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
      text = JSON.parse(data.content).text; // full replace, even when the response is lost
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
      snapshots.push(JSON.parse(JSON.parse(String(init?.body)).content).text);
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

  it('bounds persistent failure and does not retry after task end', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const recovery = new ProgressRecovery({ request }, 'om_origin');
    try {
      recovery.start('fetch failed');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).toHaveBeenCalledTimes(4);
      recovery.update('new snapshot');
      await recovery.finish('已中断');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
