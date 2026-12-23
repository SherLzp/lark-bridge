import { describe, expect, it, vi } from 'vitest';
import { forwardCommentary } from '../../../src/bot/commentary';
import { initialState, reduce } from '../../../src/card/run-state';
import { finalAnswerOnlyState } from '../../../src/bot/cot';
import type { AgentEvent } from '../../../src/agent/types';

async function* events(): AsyncIterable<AgentEvent> {
  yield { type: 'thinking', delta: 'private summary' };
  yield { type: 'text', delta: 'Please confirm this step.\n\n', progressId: 'progress-1' };
  yield { type: 'text', delta: 'ordinary stream' };
  yield { type: 'done', terminationReason: 'interrupted' };
}

describe('independent commentary delivery', () => {
  it('sends complete Markdown commentary as a native rich post, not literal text', async () => {
    const markdown = '目前进度：\n\n- **资料**：已取齐。\n- **系统**：推送至 `main`，**5 项**检查通过。\n\n**尚未完成：剩余处理。**';
    async function* progress(): AsyncIterable<AgentEvent> {
      yield { type: 'text', delta: markdown + '\n\n', progressId: 'styled-progress' };
    }
    const request = vi.fn(async () => ({ message_id: 'om_formatted' }));
    const result: AgentEvent[] = [];
    for await (const evt of forwardCommentary(progress(), { request }, 'run', 'om_origin', true)) result.push(evt);
    const [path, init] = request.mock.calls[0]! as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(path).toBe('/open-apis/im/v1/messages/om_origin/reply');
    expect(body.msg_type).toBe('post');
    expect(body.reply_in_thread).toBe(true);
    expect(JSON.parse(body.content)).toEqual({ zh_cn: { title: '', content: [[{ tag: 'md', text: markdown }]] } });
    expect(result[0]).toMatchObject({ delivered: true });
  });

  it('keeps a progress email literal in the original reply thread', async () => {
    async function* stream(): AsyncIterable<AgentEvent> {
      yield { type: 'text', delta: 'Send to team+demo@example.org; ask @Alice.', progressId: 'email' };
    }
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ message_id: 'om_receipt' }));
    const out = [];
    for await (const e of forwardCommentary(stream(), {request}, 'run', 'om_origin', true)) out.push(e);
    const payload = JSON.parse(String(request.mock.calls[0]![1]?.body));
    expect(JSON.parse(payload.content).zh_cn.content[0]).toEqual([{tag:'md',text:'Send to team+demo@example.org; ask @Alice.'}]);
    expect(out[0]).toMatchObject({delivered:true});
  });

  it('never retries or puts an audited commentary chunk into the final backlog', async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error('policy denied'), {code:230028, retryable:false}); });
    const report = vi.fn(async () => {});
    const out = [];
    for await (const e of forwardCommentary(events(), {request}, 'run', 'om_origin', true, report)) out.push(e);
    expect(request).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(out.some(e => e.type === 'text' && e.progressId)).toBe(false);
    expect(out.some(e => e.type === 'done')).toBe(true);
  });

  it('sends before task end and excludes only receipted progress from stop output', async () => {
    const sent: string[] = [];
    const client = { request: async (_path: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).content);
      return { message_id: 'om_sent' };
    } };
    const stream = forwardCommentary(events(), client, 'run', 'om_origin', true);
    const iterator = stream[Symbol.asyncIterator]();
    let state = initialState;
    state = reduce(state, (await iterator.next()).value);
    expect(sent).toHaveLength(0);
    const progress = (await iterator.next()).value;
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).zh_cn.content[0][0].text).toBe('Please confirm this step.');
    expect(progress.delivered).toBe(true);
    state = reduce(state, progress);
    state = reduce(state, (await iterator.next()).value);
    state = reduce(state, (await iterator.next()).value);
    expect(finalAnswerOnlyState(state).blocks).toEqual([
      { kind: 'text', content: 'ordinary stream', streaming: false },
    ]);
    expect(sent.join('')).not.toContain('private summary');
  });

  it('reuses the same UUID and body after a lost response', async () => {
    vi.useFakeTimers();
    const bodies: string[] = [];
    const client = { request: async (_path: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) throw new TypeError('fetch failed');
      return { message_id: 'om_same' };
    } };
    try {
      const collected: AgentEvent[] = [];
      const task = (async () => {
        for await (const evt of forwardCommentary(events(), client, 'run', 'om_origin')) collected.push(evt);
      })();
      await vi.advanceTimersByTimeAsync(1_001);
      await task;
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toBe(bodies[1]);
      expect(collected[1]).toMatchObject({ delivered: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('retains only undelivered chunks when a long progress message partly fails', async () => {
    const text = '😀'.repeat(12_000) + 'still awaiting confirmation';
    async function* long(): AsyncIterable<AgentEvent> {
      yield { type: 'text', delta: text, progressId: 'long' };
    }
    let calls = 0;
    const client = { request: async () => {
      if (++calls > 1) throw Object.assign(new Error('rejected'), { retryable: false });
      return { message_id: 'om_chunk' };
    } };
    const output: AgentEvent[] = [];
    for await (const evt of forwardCommentary(long(), client, 'run', 'om_origin')) output.push(evt);
    expect(output).toEqual([{ type: 'text', delta: 'still awaiting confirmation', progressId: 'long' }]);
  });

  it('keeps rejected progress in the final fallback instead of pretending it was delivered', async () => {
    const client = { request: async () => { throw Object.assign(new Error('denied'), { retryable: false }); } };
    let state = initialState;
    for await (const evt of forwardCommentary(events(), client, 'run', 'om_origin')) state = reduce(state, evt);
    expect(JSON.stringify(finalAnswerOnlyState(state))).toContain('Please confirm this step.');
  });
});
