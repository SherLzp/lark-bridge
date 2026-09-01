import { describe, expect, it } from 'vitest';
import type { AgentRun } from '../../../src/agent/types.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';

describe('ActiveRuns follow-ups', () => {
  it('steers a capable active run without stopping it', async () => {
    const active = new ActiveRuns();
    const steered: string[] = [];
    const steering = {
      ...run('interrupt'),
      async steer(prompt: string) {
        steered.push(prompt);
        return true;
      },
    };
    active.register('codex', steering);

    expect(await active.steerFollowUp('codex', 'new direction')).toBe(true);
    expect(steered).toEqual(['new direction']);
    expect(steering.stopped).toBe(false);
    expect(active.get('codex')?.run).toBe(steering);
  });

  it('interrupts only runs that opt into immediate follow-ups', async () => {
    const active = new ActiveRuns();
    const interrupting = run('interrupt');
    active.register('codex', interrupting);

    expect(active.interruptForFollowUp('codex')).toBe(true);
    await Promise.resolve();
    expect(interrupting.stopped).toBe(true);

    const queued = run('queue');
    active.register('claude', queued);
    expect(active.interruptForFollowUp('claude')).toBe(false);
    expect(queued.stopped).toBe(false);
  });
});

function run(followUpMode: 'queue' | 'interrupt'): AgentRun & { stopped: boolean } {
  return {
    runId: followUpMode,
    followUpMode,
    stopped: false,
    events: { async *[Symbol.asyncIterator]() {} },
    async stop() {
      this.stopped = true;
    },
    async waitForExit() {
      return true;
    },
  };
}
