import type { AgentEvent } from './types';

const BATCH_MS = 600;
const TOOL_HEADING_GAP_MS = 12_000;
type Heading = Extract<AgentEvent, { type: 'activity' }>;

/**
 * Coalesce observed ACP tool activity into panel-only headings. A fresh
 * authored heading delays the next batch; it never discards observed work.
 */
export class AgyPanelActivity {
  private readonly inFlight = new Map<string, number>();
  private readonly completed = new Map<string, number>();
  private readonly failed = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private nextToolHeadingAt = 0;

  constructor(private readonly emit: (event: Heading) => void) {}

  authored(title: string): void {
    this.nextToolHeadingAt = performance.now() + TOOL_HEADING_GAP_MS;
    this.emit({ type: 'activity', title, source: 'agent' });
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.schedule();
    }
  }

  started(category: string): void {
    increment(this.inFlight, category);
    this.schedule();
  }

  finished(category: string, failed: boolean): void {
    const count = this.inFlight.get(category) ?? 0;
    if (!count) return;
    if (count === 1) this.inFlight.delete(category);
    else this.inFlight.set(category, count - 1);
    increment(failed ? this.failed : this.completed, category);
    this.schedule();
  }

  resetTurn(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.inFlight.clear();
    this.completed.clear();
    this.failed.clear();
  }

  private schedule(): void {
    if (this.timer) return;
    const wait = Math.max(BATCH_MS, Math.ceil(this.nextToolHeadingAt - performance.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const title = [
        describe('进行中', this.inFlight),
        describe('已完成', this.completed),
        describe('失败', this.failed),
      ].filter(Boolean).join('；');
      this.completed.clear();
      this.failed.clear();
      if (title) {
        this.nextToolHeadingAt = performance.now() + TOOL_HEADING_GAP_MS;
        this.emit({ type: 'activity', title, source: 'tool' });
      }
    }, wait);
    this.timer.unref();
  }
}

function increment(counts: Map<string, number>, category: string): void {
  counts.set(category, (counts.get(category) ?? 0) + 1);
}

function describe(label: string, counts: Map<string, number>): string | undefined {
  if (!counts.size) return;
  const entries = [...counts];
  const brief = entries.slice(0, 2).map(([kind, count]) => `${kind} ${count} 次`).join('、');
  const tail = entries.length > 2 ? `等，共 ${entries.reduce((total, [, count]) => total + count, 0)} 次` : '';
  return `${label}：${brief}${tail}`;
}
