import { describe, expect, it } from 'vitest';
import { codexQuotaRows, agyQuotaRows } from '../../../src/agent/usage';

describe('native account quotas', () => {
  it('takes the authoritative Codex buckets and keeps the real window lengths', () => {
    const bucket = { primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1795600000 },
      secondary: { usedPercent: 100, windowDurationMins: 300 } };
    expect(codexQuotaRows({ accountId: 'private', rateLimits: bucket,
      rateLimitsByLimitId: { codex: bucket } })).toEqual([
      { name: 'Codex 7 天', percent: 100, resetsAt: 1795600000 },
      { name: 'Codex 5 小时', percent: 0 },
    ]);
  });

  it('does not turn a missing window, a balance, or an invalid percentage into remaining quota', () => {
    expect(codexQuotaRows({ rateLimits: { primary: { usedPercent: null, windowDurationMins: 300 },
      secondary: { usedPercent: -5, windowDurationMins: 10080 }, credits: { balance: '17.2' } } })).toEqual([]);
    expect(codexQuotaRows({})).toEqual([]);
  });

  it('projects AGY status-line quota, including explicit zero, with no identity fields', () => {
    expect(agyQuotaRows({ 'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-25T13:00:00Z' },
      'gemini-weekly': { remaining_fraction: .8754 }, '3p-5h': { remaining_fraction: .8, disabled: true },
      ignored: { remaining_fraction: 2 }, email: 'private' })).toEqual([
      { name: 'Gemini 5 小时', percent: 0, resetsAt: 1795611600 },
      { name: 'Gemini 周额度', percent: 87.54 },
    ]);
  });
});
