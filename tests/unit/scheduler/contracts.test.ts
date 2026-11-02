import { createDefaultProfileConfig, normalizeProfileConfig } from '../../../src/config/profile-schema';
import { formatRootConfig } from '../../../src/config/profile-store';
import { describe, expect, it } from 'vitest';
import { parseSchedule, schedulePrefix, validateSchedulerConfig } from '../../../src/scheduler/contracts';

const now = Date.parse('2026-11-02T10:00:00Z');
describe('local schedule boundary', () => {
  it('requires an absolute future instant and preserves explicit offsets', () => {
    expect(parseSchedule({ title: 'Review', objective: 'Check files', at: '2026-11-03T09:00:00+09:00', key: 'request-1' }, now))
      .toEqual({ title: 'Review', objective: 'Check files', at: '2026-11-03T00:00:00.000Z', key: 'request-1' });
    for (const at of ['tomorrow', '2026-11-03T09:00:00', '2026-11-01T09:00:00Z', '2026-11-33T09:00:00Z', '2027-02-30T09:00:00Z']) {
      expect(() => parseSchedule({ title: 'a', objective: 'b', at, key: 'k' }, now)).toThrow();
    }
  });
  it('rejects unbounded recurrence and caller-supplied identity or executable fields', () => {
    const valid = { title: 'a', objective: 'b', at: '2026-11-03T09:00:00Z', key: 'k' };
    expect(() => parseSchedule({ ...valid, everySeconds: 0 }, now)).toThrow();
    expect(() => parseSchedule({ ...valid, everySeconds: 59 }, now)).toThrow();
    expect(() => parseSchedule({ ...valid, actorId: 'other' }, now)).toThrow();
    expect(() => parseSchedule({ ...valid, command: 'sh anything' }, now)).toThrow();
    expect(parseSchedule({ ...valid, everySeconds: 86400 }, now).everySeconds).toBe(86400);
  });
  it('isolates requesters, conversations, and local workers', () => {
    expect(schedulePrefix('node-1', 'chat-1', 'user-1')).not.toBe(schedulePrefix('node-1', 'chat-1', 'user-2'));
    expect(schedulePrefix('node-1', 'chat-1', 'user-1')).not.toBe(schedulePrefix('node-1', 'chat-2', 'user-1'));
    expect(schedulePrefix('node-1', 'chat-1', 'user-1')).not.toBe(schedulePrefix('node-2', 'chat-1', 'user-1'));
  });
  it('preserves opt-in scheduling through profile save and normalization', () => {
    const scheduler = { address: '127.0.0.1:7233', namespace: 'default', workerId: 'node-1' };
    const base = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app: { id: 'test', secret: 'test', tenant: 'feishu' } } });
    const profile = normalizeProfileConfig({ ...base, scheduler });
    const stored = JSON.parse(formatRootConfig({ schemaVersion: 2, activeProfile: 'test', preferences: {}, profiles: { test: profile } }));
    expect(normalizeProfileConfig(stored.profiles.test).scheduler).toEqual(scheduler);
  });
  it('is opt-in and accepts only a local Temporal endpoint with an explicit worker identity', () => {
    expect(validateSchedulerConfig(undefined)).toBeUndefined();
    expect(validateSchedulerConfig({ address: '127.0.0.1:7233', namespace: 'default', workerId: 'dgx0' })).toBeTruthy();
    for (const address of ['remote.example:7233', 'user:password@localhost:7233', 'http://localhost:7233']) {
      expect(() => validateSchedulerConfig({ address, namespace: 'default', workerId: 'dgx0' })).toThrow();
    }
  });
});
