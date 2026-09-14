import { describe, expect, it } from 'vitest';
import { consumeCotEvents, CotClient, CotPublisher, cotBriefToolTitle, finalAnswerOnlyState } from '../../../src/bot/cot.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { RunState } from '../../../src/card/run-state.js';

describe('COT event mapping', () => {
  it('publishes assistant progress text and brief tool summaries', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-1',
      scope: 'oc_chat:omt_topic',
      inputPreview: 'draw a bear',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'text', delta: '我会先生成图片。' },
      { type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'echo bear' } },
      { type: 'tool_result', id: 'tool-1', output: 'ok', isError: false },
      { type: 'text', delta: '图片已经生成。' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'brief' });

    const eventTypes = client.events.map((event) => event.event_type);
    expect(eventTypes).toContain('TEXT_MESSAGE_START');
    expect(eventTypes).toContain('TEXT_MESSAGE_CONTENT');
    expect(eventTypes).toContain('TEXT_MESSAGE_END');
    expect(eventTypes).toContain('TOOL_CALL_START');
    expect(eventTypes).toContain('TOOL_CALL_RESULT');
    expect(eventTypes).not.toContain('TOOL_CALL_ARGS');

    const textDeltas = client.events
      .filter((event) => event.event_type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => JSON.parse(event.content).delta);
    expect(textDeltas).toEqual(['我会先生成图片。', '图片已经生成。']);

    const toolResult = client.events.find((event) => event.event_type === 'TOOL_CALL_RESULT');
    expect(JSON.parse(toolResult?.content ?? '{}').content).toContain('command_execution');
    expect(client.completed).toEqual(['done']);
  });

  it.each(['brief', 'detailed'] as const)('preserves progress boundaries in %s mode', async (detail) => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'boundaries', scope: 'oc_chat', inputPreview: 'check',
    });
    await publisher.start();
    await consumeCotEvents(iterate([
      { type: 'text', delta: '开始核对。' },
      { type: 'thinking', blockId: 'item-1:0', delta: '**Reading' },
      { type: 'thinking', blockId: 'item-1:0', delta: ' source**' },
      { type: 'thinking', blockId: 'item-1:1', delta: '**Checking state**' },
      { type: 'thinking', blockId: 'item-2:0', delta: '**Reviewing changes**' },
      { type: 'tool_use', id: 'tool', name: 'Read', input: {} },
      { type: 'tool_result', id: 'tool', output: 'ok', isError: false },
      { type: 'thinking', delta: 'Legacy summary' },
      { type: 'text', delta: '核对完成。' },
      { type: 'thinking', delta: 'Another legacy summary' },
      { type: 'final_text', content: '最终结果。' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail, showTools: false });

    const contents = (type: string) => client.events.filter(e => e.event_type === type)
      .map(e => JSON.parse(e.content));
    expect(contents('TEXT_MESSAGE_CONTENT').map(e => e.delta)).toEqual(['开始核对。', '核对完成。']);
    expect(new Set(contents('TEXT_MESSAGE_START').map(e => e.messageId)).size).toBe(2);
    const starts = contents('REASONING_MESSAGE_START').map(e => e.messageId);
    if (detail === 'brief') {
      expect(starts).toEqual([]);
      expect(contents('REASONING_MESSAGE_CONTENT')).toEqual([]);
    } else {
      expect(starts).toHaveLength(5);
      expect(new Set(starts).size).toBe(5);
      expect(contents('REASONING_MESSAGE_END').map(e => e.messageId)).toEqual(starts);
      const rendered = starts.map(id => contents('REASONING_MESSAGE_CONTENT')
        .filter(e => e.messageId === id).map(e => e.delta).join(''));
      expect(rendered).toEqual(['**Reading source**', '**Checking state**', '**Reviewing changes**',
        'Legacy summary', 'Another legacy summary']);
    }
    expect(contents('TOOL_CALL_START')).toEqual([]);
    expect(client.completed).toEqual(['done']);
  });

  it('includes tool args and output only in detailed mode', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-2',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'pwd' } },
      { type: 'tool_result', id: 'tool-1', output: 'workspace', isError: false },
      {
        type: 'tool_use',
        id: 'tool-2',
        name: 'FileChange',
        input: { changes: [{ path: 'src/a.ts', kind: 'update' }] },
      },
      { type: 'tool_result', id: 'tool-2', output: 'update src/a.ts', isError: false },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    expect(client.events.map((event) => event.event_type)).toContain('TOOL_CALL_ARGS');
    const args = client.events.filter((event) => event.event_type === 'TOOL_CALL_ARGS');
    expect(args.map((event) => event.content).join('\n')).toContain('src/a.ts');
    const result = client.events.find(
      (event) =>
        event.event_type === 'TOOL_CALL_RESULT' &&
        JSON.parse(event.content).toolCallId === 'tool-1',
    );
    expect(JSON.parse(result?.content ?? '{}').content).toBe('workspace');
  });

  it('can show reasoning summaries without exposing tool commands', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-reasoning-only',
      scope: 'oc_chat',
      inputPreview: 'review the issue',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'thinking', delta: '先确认现象，再定位最早出错的边界。' },
      { type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'secret command' } },
      { type: 'tool_result', id: 'tool-1', output: 'raw output', isError: false },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed', showTools: false });

    expect(client.events.map((event) => event.event_type)).toContain(
      'REASONING_MESSAGE_CONTENT',
    );
    expect(client.events.map((event) => event.event_type)).not.toContain(
      'TOOL_CALL_START',
    );
    expect(client.events.map((event) => event.content).join('\n')).not.toContain(
      'secret command',
    );
  });

  it('keeps detailed event content within the COT API byte limit', async () => {
    const client = new FakeCotClient();
    client.maxContentBytes = 900;
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-bounded',
      scope: 'oc_chat',
      inputPreview: '用'.repeat(1_000),
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      {
        type: 'tool_use',
        id: 'tool-1',
        name: 'command_execution',
        input: { command: `echo ${'测'.repeat(1_000)}` },
      },
      { type: 'tool_result', id: 'tool-1', output: '答'.repeat(1_000), isError: false },
      { type: 'text', delta: '进'.repeat(1_000) },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    expect(publisher.disabled).toBe(false);
    expect(client.completed).toEqual(['done']);
    expect(client.events.map((event) => event.event_type)).toEqual(expect.arrayContaining([
      'RUN_STARTED',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_RESULT',
      'TEXT_MESSAGE_CONTENT',
    ]));
    expect(client.events.every((event) => Buffer.byteLength(event.content, 'utf8') <= 900))
      .toBe(true);
    expect(client.events.every((event) => {
      JSON.parse(event.content);
      return true;
    })).toBe(true);
  });

  it('derives final answer state from text blocks only', () => {
    const state: RunState = {
      blocks: [
        { kind: 'tool', tool: { id: 'tool', name: 'command_execution', input: {}, status: 'done' } },
        { kind: 'text', content: 'final', streaming: false },
      ],
      reasoning: { content: 'hidden', active: true },
      footer: 'streaming',
      terminal: 'done',
    };

    expect(finalAnswerOnlyState(state)).toMatchObject({
      blocks: [{ kind: 'text', content: 'final' }],
      reasoning: { content: '', active: false },
      footer: null,
    });
  });

  it('uses the legacy tool header format for brief COT titles', () => {
    expect(cotBriefToolTitle('command_execution', { command: 'echo hello' }, 'done'))
      .toContain('✅ command_execution');
    expect(cotBriefToolTitle('command_execution', { command: 'echo hello' }, 'done'))
      .toContain('echo hello');
  });

  it('creates the CoT bubble once, addressed to the origin message in a topic', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      // In a topic the trigger message is itself in-topic, so the bubble
      // inherits its thread. No thread_id is passed — message_cot rejects it.
      originMessageId: 'om_in_topic',
      runId: 'run-topic',
      scope: 'oc_chat:omt_topic',
      inputPreview: 'in a topic',
    });
    await publisher.start();

    // Exactly one create — never a second (that would render a duplicate).
    expect(client.createCalls).toEqual([
      { chatId: 'oc_chat', originMessageId: 'om_in_topic' },
    ]);
    expect(publisher.disabled).toBe(false);
  });

  it('disables the publisher when the create is rejected and never retries', async () => {
    const client = new FakeCotClient();
    client.failCreate = new Error('COT API failed: code=10002 msg=Bot/User can NOT be out of the chat.');
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-rejected',
      scope: 'oc_chat:omt_topic',
      inputPreview: 'in a topic',
    });
    await publisher.start();

    expect(client.createCalls).toHaveLength(1);
    expect(publisher.disabled).toBe(true);
  });

  it('disables the publisher when the create returns unusable ids and never retries', async () => {
    const client = new FakeCotClient();
    // code=0 response missing cot_id/message_id: the bubble may exist
    // server-side, so a second create would render a duplicate.
    client.createResult = { unexpected: 'shape' };
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-missing-ids',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    expect(client.createCalls).toHaveLength(1);
    expect(publisher.disabled).toBe(true);
  });

  it('addresses CoT create to the chat with the origin message id', async () => {
    const client = new CotClient({ tenant: 'feishu', appId: 'app', appSecret: 'secret' });
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    // Intercept the HTTP layer so we assert only how create() shapes the request.
    (client as unknown as { request: CotClient['request'] }).request = async (path, init) => {
      calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
      return { cot_id: 'cot_x', message_id: 'om_x' };
    };

    await client.create('oc_chat', 'om_origin');
    expect(calls[0]?.path).toContain('receive_id_type=chat_id');
    // thread_id is never a valid receive type for message_cot.
    expect(calls[0]?.path).not.toContain('thread_id');
    expect(calls[0]?.body).toMatchObject({ receive_id: 'oc_chat', origin_message_id: 'om_origin' });
  });

  it('marks the publisher degraded when COT updates fail', async () => {
    const client = new FakeCotClient();
    client.failUpdate = new Error('field validation failed');
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-degraded',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();

    await consumeCotEvents(iterate([
      { type: 'text', delta: 'working' },
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'brief' });

    expect(publisher.disabled).toBe(true);
    expect(publisher.degradedReason).toBe('field validation failed');
    expect(client.completed).toEqual([]);
  });
});

class FakeCotClient {
  events: Array<{ event_type: string; content: string; timestamp: number }> = [];
  completed: string[] = [];
  createCalls: Array<{ chatId: string; originMessageId?: string }> = [];
  failUpdate: Error | undefined;
  failCreate: Error | undefined;
  createResult: Record<string, unknown> | undefined;
  maxContentBytes: number | undefined;

  async create(chatId: string, originMessageId?: string): Promise<Record<string, unknown>> {
    this.createCalls.push({ chatId, originMessageId });
    if (this.failCreate) throw this.failCreate;
    return this.createResult ?? { cot_id: 'cot_fake', message_id: 'om_cot_fake' };
  }

  async update(_ref: unknown, events: readonly { event_type: string; content: string; timestamp: number }[]): Promise<void> {
    if (this.failUpdate) throw this.failUpdate;
    if (
      this.maxContentBytes &&
      events.some((event) => Buffer.byteLength(event.content, 'utf8') > this.maxContentBytes!)
    ) {
      throw new Error('content too long');
    }
    this.events.push(...events);
  }

  async complete(_ref: unknown, reason: string): Promise<void> {
    this.completed.push(reason);
  }
}

async function* iterate(events: readonly AgentEvent[]): AsyncIterable<AgentEvent> {
  for (const event of events) yield event;
}
