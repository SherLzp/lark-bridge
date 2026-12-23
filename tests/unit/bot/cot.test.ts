import { describe, expect, it, vi } from 'vitest';
import { consumeCotEvents, CotClient, CotPublisher, cotBriefToolTitle, finalAnswerOnlyState } from '../../../src/bot/cot.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { RunState } from '../../../src/card/run-state.js';

describe('COT event mapping', () => {
  it.each(['done', 'error', 'throw'] as const)('keeps a single running state without heartbeat or tool chatter until %s', async terminal => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-14T12:00:00Z'));
    const client = new FakeCotClient();
    const publisher = new CotPublisher({ client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'live-status', scope: 'oc_chat', inputPreview: 'run' });
    const events: AgentEvent[] = [{ type: 'tool_use', id: 'tool', name: 'Read', input: { secret: 'hidden' } }];
    let release!: () => void;
    let fail = false;
    async function* stream(): AsyncIterable<AgentEvent> {
      while (true) {
        while (events.length) yield events.shift()!;
        if (fail) throw new Error('stream lost');
        await new Promise<void>(resolve => { release = resolve; });
      }
    }
    try {
      await publisher.start();
      const task = consumeCotEvents(stream(), publisher, { detail: 'brief', showTools: false });
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      const steps = () => client.events.filter(e => e.event_type === 'STEP_STARTED')
        .map(e => JSON.parse(e.content).stepName).join('\n');
      expect(steps()).toBe('执行中');
      const countBeforeResult = client.events.length;
      events.push({ type: 'tool_result', id: 'tool', output: 'sensitive output', isError: false });
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(steps()).toBe('执行中');
      expect(client.events).toHaveLength(countBeforeResult);
      expect(JSON.stringify(client.events)).not.toContain('sensitive output');
      if (terminal === 'throw') fail = true;
      else events.push(terminal === 'done' ? { type: 'done', terminationReason: 'normal' }
        : { type: 'error', message: 'failed', terminationReason: 'failed' });
      release();
      await task;
      const count = client.events.length;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(client.events).toHaveLength(count);
      expect(client.completed).toEqual([terminal === 'done' ? 'done' : 'error']);
      if (terminal !== 'done') expect(client.events.some(e => e.event_type === 'RUN_ERROR')).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('preserves an authored email in the panel', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({ client, chatId:'oc_chat', originMessageId:'om_origin',
      runId:'literal', scope:'chat', inputPreview:'run' });
    await publisher.start();
    await consumeCotEvents(iterate([{type:'activity',title:'Contact',detail:'ops@example.org',source:'agent'},
      {type:'done',terminationReason:'normal'}]),publisher,{detail:'brief',showTools:false});
    expect(client.events.some(e => e.event_type==='TEXT_MESSAGE_CONTENT' &&
      JSON.parse(e.content).delta.includes('ops@example.org'))).toBe(true);
  });

  it('stops an audited panel without replaying its text in progress recovery', async () => {
    const client = new FakeCotClient();
    const reject = vi.spyOn(client, 'update').mockRejectedValue(Object.assign(new Error('provider policy'),{code:230028}));
    const onDegraded=vi.fn(), onAuditRejected=vi.fn(async () => {});
    const publisher = new CotPublisher({ client, chatId:'oc_chat', originMessageId:'om_origin',
      runId:'blocked', scope:'chat', inputPreview:'run', onDegraded, onAuditRejected });
    await publisher.start();
    await consumeCotEvents(iterate([{type:'activity',title:'Contact',detail:'ops@example.org',source:'agent'},
      {type:'done',terminationReason:'normal'}]),publisher,{detail:'brief',showTools:false});
    expect(reject).toHaveBeenCalledTimes(1);
    expect(onAuditRejected).toHaveBeenCalledTimes(1);
    expect(onDegraded).not.toHaveBeenCalled();
  });

  it('omits individual tool successes, failures and counters when tool details are hidden', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({ client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'tool-status', scope: 'oc_chat', inputPreview: 'run' });
    await publisher.start();
    await consumeCotEvents(iterate([
      {type:'tool_use',id:'a',name:'Read',input:{file_path:'private-path'}},
      {type:'tool_use',id:'b',name:'command_execution',input:{command:'secret-command'}},
      {type:'tool_result',id:'a',output:'private-output',isError:false},
      {type:'tool_result',id:'b',output:'private-error',isError:true},
      {type:'done',terminationReason:'normal'},
    ]),publisher,{detail:'detailed',showTools:false});
    const content=client.events.map(e=>JSON.parse(e.content).stepName??'').join('\n');
    expect(client.events.filter(e=>e.event_type==='STEP_STARTED').map(e=>JSON.parse(e.content).stepName))
      .toEqual(['执行中']);
    expect(content).not.toContain('command_execution');
    expect(content).not.toContain('失败');
    for(const hidden of ['private-path','secret-command','private-output','private-error'])
      expect(JSON.stringify(client.events)).not.toContain(hidden);
    expect(client.events.some(e=>e.event_type.startsWith('TOOL_CALL'))).toBe(false);
  });

  it('publishes separate activity headings while the run is open and tool details are hidden', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    const publisher = new CotPublisher({ client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'agy-public-progress', scope: 'oc_chat', inputPreview: 'run' });
    let resolve!: () => void;
    const hold = new Promise<void>(release => { resolve = release; });
    async function* stream(): AsyncIterable<AgentEvent> {
      yield { type: 'progress', delta: 'AGY 会话已就绪。' };
      yield { type: 'activity', title: '核对两份账目', detail: '先对照同一期间的记录，避免把跨期差异算进去。', source: 'agent' };
      yield { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'private-path' } };
      yield { type: 'tool_result', id: 'a', output: 'private-output', isError: false };
      yield { type: 'text', delta: '两份账目的日期不一致。\n\n', progressId: 'milestone-1' };
      yield { type: 'activity', title: '核验更正记录', detail: '日期对不上，先查更正版本再决定采用哪份。', source: 'agent' };
      await hold;
      yield { type: 'final_text', content: 'separate final answer' };
      yield { type: 'done', terminationReason: 'normal' };
    }
    await publisher.start();
    const task = consumeCotEvents(stream(), publisher, { detail: 'brief', showTools: false });
    try {
      await vi.advanceTimersByTimeAsync(601);
      const contents = client.events.filter(e => e.event_type === 'TEXT_MESSAGE_CONTENT').map(e => JSON.parse(e.content));
      expect(contents.map(e => e.delta.trim())).toEqual([
        'AGY 会话已就绪。', '核对两份账目\n先对照同一期间的记录，避免把跨期差异算进去。',
        '两份账目的日期不一致。', '核验更正记录\n日期对不上，先查更正版本再决定采用哪份。',
      ]);
      expect(new Set(contents.map(e => e.messageId)).size).toBe(4);
      expect(client.completed).toEqual([]);
      expect(client.events.some(e => e.event_type.startsWith('TOOL_CALL'))).toBe(false);
    } finally {
      resolve();
      await task;
      vi.useRealTimers();
    }
    expect(JSON.stringify(client.events)).not.toMatch(/private-path|private-output|separate final answer/);
  });

  it('does not call an ended stream a completed task without a terminal event', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({client,chatId:'oc_chat',originMessageId:'om_origin',
      runId:'missing-terminal',scope:'oc_chat',inputPreview:'run'});
    await publisher.start();
    await consumeCotEvents(iterate([{type:'text',delta:'正在核对。'}]),publisher,{detail:'brief',showTools:false});
    expect(client.events.some(e=>e.event_type==='RUN_ERROR')).toBe(true);
    expect(client.completed).toEqual(['error']);
  });

  it('announces a continuing run on age rotation, without declaring the run finished', async () => {
    vi.useFakeTimers();
    const client=new FakeCotClient();
    const publisher=new CotPublisher({client,chatId:'oc_chat',originMessageId:'om_topic',
      runId:'long-run',scope:'oc_chat',inputPreview:'run',replyInThread:true});
    try {
      await publisher.start();
      await vi.advanceTimersByTimeAsync(601);
      await vi.advanceTimersByTimeAsync(30*60*1000);
      publisher.enqueue('STEP_STARTED',{stepId:'next',stepName:'仍在检查'});
      await vi.advanceTimersByTimeAsync(601);
      expect(client.continuations).toEqual([{originMessageId:'om_topic',cotId:'cot_fake_2',replyInThread:true}]);
      expect(client.events.some(e=>JSON.parse(e.content).stepName?.includes('任务继续中'))).toBe(true);
      expect(client.events.filter(e=>e.event_type==='RUN_STARTED')).toHaveLength(2);
      expect(client.events.some(e=>e.event_type==='RUN_FINISHED')).toBe(false);
      expect(client.completed).toEqual(['done']);
    }finally{await publisher.finish('done');vi.useRealTimers()}
  });

  it.each([false,true])('does not announce continuation when a long run finishes (edit limit: %s)', async editLimit => {
    vi.useFakeTimers();
    const client=new FakeCotClient();
    const publisher=new CotPublisher({client,chatId:'oc_chat',originMessageId:'om_origin',
      runId:'finishing-run',scope:'oc_chat',inputPreview:'run'});
    try {
      await publisher.start();
      await vi.advanceTimersByTimeAsync(30*60*1000+1);
      if(editLimit)client.failUpdate=Object.assign(new Error('edit cap'),{code:230072});
      await consumeCotEvents(iterate([{type:'done',terminationReason:'normal'}]),publisher,{detail:'brief'});
      expect(client.createCalls).toHaveLength(1);
      expect(client.continuations).toEqual([]);
      expect(client.completed).toEqual(['done']);
    }finally{vi.useRealTimers()}
  });

  it('sends a deduplicated continuation notice to the original topic as native Markdown', async () => {
    const client=new CotClient({tenant:'lark',appId:'test',appSecret:'test'});
    const request=vi.spyOn(client,'request').mockResolvedValue({message_id:'om_notice'});
    const ref={cotId:'cot_next',messageId:'om_next'};
    await client.announceContinuation('om_original',ref,true);
    expect(request.mock.calls[0]?.[0]).toBe('/open-apis/im/v1/messages/om_original/reply');
    const body=JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({msg_type:'post',uuid:'cot-continued-cot_next',reply_in_thread:true});
    expect(JSON.parse(body.content).zh_cn.content[0][0]).toMatchObject({tag:'md'});
    expect(body.content).toContain('任务仍在继续');
    request.mockResolvedValue({});
    await expect(client.announceContinuation('om_original',ref,true)).rejects.toThrow('missing message_id');
  });

  it('keeps the new panel usable if the continuation notice fails', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    client.announceContinuation = async () => { throw new Error('notice unavailable'); };
    const onDegraded = vi.fn();
    const publisher = new CotPublisher({client,chatId:'oc_chat',originMessageId:'om_origin',
      runId:'notice-failure',scope:'oc_chat',inputPreview:'run',onDegraded});
    try {
      await publisher.start();
      await vi.advanceTimersByTimeAsync(30*60*1000+1);
      publisher.enqueue('STEP_STARTED',{stepId:'next',stepName:'仍在检查'});
      await vi.advanceTimersByTimeAsync(601);
      expect(onDegraded).toHaveBeenCalledWith('continuation notice failed');
      expect(publisher.disabled).toBe(false);
      expect(client.events.some(e=>JSON.parse(e.content).stepName==='仍在检查')).toBe(true);
      expect(client.completedRefs[0]).toMatchObject({cotId:'cot_fake'});
    }finally{await publisher.finish('done');vi.useRealTimers()}
  });

  it('does not create duplicate panels while rotation is awaiting its notice', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    let release!: () => void;
    client.announceContinuation = () => new Promise<void>(resolve => { release = resolve; });
    const publisher = new CotPublisher({client,chatId:'oc_chat',originMessageId:'om_origin',
      runId:'slow-notice',scope:'oc_chat',inputPreview:'run'});
    try {
      await publisher.start();
      await vi.advanceTimersByTimeAsync(30*60*1000+1);
      publisher.enqueue('STEP_STARTED',{stepId:'first',stepName:'检查一'});
      await vi.advanceTimersByTimeAsync(601);
      publisher.enqueue('STEP_STARTED',{stepId:'second',stepName:'检查二'});
      await vi.advanceTimersByTimeAsync(1201);
      expect(client.createCalls).toHaveLength(2);
      release();
      await publisher.finish('done');
      expect(client.createCalls).toHaveLength(2);
      expect(client.events.some(e=>JSON.parse(e.content).stepName==='检查二')).toBe(true);
      expect(client.events.every((e,i)=>i===0||e.timestamp>client.events[i-1]!.timestamp)).toBe(true);
    }finally{vi.useRealTimers()}
  });

  it('also reports a failed completion, rather than silently leaving the spinner active', async () => {
    const client = new FakeCotClient();
    client.complete = async () => { throw new Error('completion unavailable'); };
    const onDegraded = vi.fn();
    const publisher = new CotPublisher({ client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'finish-failure', scope: 'oc_chat', inputPreview: 'run', onDegraded });
    await publisher.start();
    await consumeCotEvents(iterate([{ type: 'done', terminationReason: 'normal' }]),
      publisher, { detail: 'brief' });
    expect(onDegraded).toHaveBeenCalledWith('completion unavailable');
    expect(publisher.disabled).toBe(true);
  });

  it('keeps the latest meaningful recovery snapshot without repetitive timer updates', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    const onStatus = vi.fn();
    const publisher = new CotPublisher({ client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'recovery-status', scope: 'oc_chat', inputPreview: 'run' });
    let release!: () => void;
    async function* stream(): AsyncIterable<AgentEvent> {
      yield { type: 'text', delta: 'checking the source' };
      await new Promise<void>(resolve => { release = resolve; });
      yield { type: 'done', terminationReason: 'normal' };
    }
    try {
      await publisher.start();
      const task = consumeCotEvents(stream(), publisher, { detail: 'brief', onStatus });
      await vi.advanceTimersByTimeAsync(601);
      publisher.disabled = true;
      const snapshotCount = onStatus.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onStatus).toHaveBeenCalled();
      expect(onStatus.mock.calls.at(-1)?.[0]).toContain('checking the source');
      expect(onStatus.mock.calls.length).toBe(snapshotCount);
      release();
      await task;
    } finally { vi.useRealTimers(); }
  });

  it('reports a COT sync failure before the agent finishes', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    client.failUpdate = new Error('sync unavailable');
    const onDegraded = vi.fn();
    const publisher = new CotPublisher({ client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'failure', scope: 'oc_chat', inputPreview: 'run', onDegraded });
    try {
      await publisher.start();
      await vi.advanceTimersByTimeAsync(601);
      expect(onDegraded).toHaveBeenCalledTimes(1);
      expect(onDegraded).toHaveBeenCalledWith('sync unavailable');
      expect(client.completed).toEqual([]);
      await publisher.finish('done');
      expect(onDegraded).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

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
    expect(contents('STEP_STARTED').map(e => e.stepName)).toEqual(['执行中', '执行进度']);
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
    const types = client.events.map(event => event.event_type);
    expect(types.indexOf('STEP_FINISHED')).toBeLessThan(types.indexOf('REASONING_START'));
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

  it('splits a burst into calls the CoT API accepts and keeps every event', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-burst',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();
    for (let i = 0; i < 90; i++) {
      // Distinct streams: nothing to fold, so this is purely about call size.
      publisher.enqueue('TOOL_CALL_ARGS', { toolCallId: `call-${i}`, delta: 'x' });
    }
    await publisher.finish('done');

    // start() emits RUN_STARTED + STEP_STARTED, so the burst is 92 events.
    expect(client.events).toHaveLength(92);
    expect(client.updateCalls.every((count) => count <= 40)).toBe(true);
    expect(client.updateCalls.length).toBeGreaterThan(1);
    expect(publisher.disabled).toBe(false);
  });

  it('keeps publishing after a transport failure instead of silencing the bubble', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    const onDegraded = vi.fn();
    const publisher = new CotPublisher({
      client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'run-transport', scope: 'oc_chat', inputPreview: 'run', onDegraded,
    });
    try {
      await publisher.start();
      client.failUpdate = Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
      publisher.enqueue('STEP_STARTED', { stepId: 'step-1', stepName: '持续运行中' });
      await vi.advanceTimersByTimeAsync(601);
      expect(publisher.disabled).toBe(false);
      expect(onDegraded).not.toHaveBeenCalled();
      client.failUpdate = undefined;
      await vi.advanceTimersByTimeAsync(1_001);
      const names = client.events.map((event) => JSON.parse(event.content).stepName).filter(Boolean);
      expect(names).toContain('持续运行中');
      expect(publisher.disabled).toBe(false);
    } finally {
      await publisher.finish('done');
      vi.useRealTimers();
    }
  });

  it('continues in a fresh bubble once Lark refuses further edits', async () => {
    vi.useFakeTimers();
    const client = new FakeCotClient();
    const onDegraded = vi.fn();
    const publisher = new CotPublisher({
      client, chatId: 'oc_chat', originMessageId: 'om_origin',
      runId: 'run-rotate', scope: 'oc_chat', inputPreview: 'run', onDegraded,
    });
    try {
      await publisher.start();
      client.failUpdate = Object.assign(
        new Error('COT HTTP 400 (code=230072 The message has reached the number of times it can be edited.)'),
        { code: 230072 },
      );
      publisher.enqueue('STEP_STARTED', { stepId: 'step-1', stepName: '第二段进度' });
      await vi.advanceTimersByTimeAsync(601);
      client.failUpdate = undefined;
      await vi.advanceTimersByTimeAsync(601);
      expect(client.createCalls).toHaveLength(2);
      expect(client.updateRefs.at(-1)).toMatchObject({ cotId: 'cot_fake_2' });
      const names = client.events.map((event) => JSON.parse(event.content).stepName).filter(Boolean);
      expect(names).toContain('第二段进度');
      // The superseded bubble is closed, so Lark stops rendering it as running
      // (no stale spinner or cancel button on the old segment).
      expect(client.completedRefs[0]).toEqual({ cotId: 'cot_fake', messageId: 'om_cot_fake' });
      expect(client.completed[0]).toBe('done');
      expect(client.continuations).toHaveLength(1);
      expect(publisher.disabled).toBe(false);
      expect(onDegraded).not.toHaveBeenCalled();
    } finally {
      await publisher.finish('done');
      expect(client.completedRefs.at(-1)).toMatchObject({ cotId: 'cot_fake_2' });
      vi.useRealTimers();
    }
  });

  it('keeps the server error detail when a CoT call is rejected', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ code: 99992402, msg: 'field validation failed' }), { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const client = new CotClient({ tenant: 'lark', appId: 'cli_test', appSecret: 'secret' });
      await expect(client.update(
        { cotId: 'cot-1', messageId: 'om-1' },
        [{ event_type: 'STEP_STARTED', content: '{}', timestamp: 1 }],
      )).rejects.toThrow('COT HTTP 400 (code=99992402 field validation failed)');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('folds a token-level reasoning burst into ordered, untangled appends', async () => {
    const client = new FakeCotClient();
    const publisher = new CotPublisher({
      client,
      chatId: 'oc_chat',
      originMessageId: 'om_origin',
      runId: 'run-tokens',
      scope: 'oc_chat',
      inputPreview: 'run',
    });
    await publisher.start();
    const text = 'Migration phase (schema check; will be no-op since head is 320) then app replacement.';
    const deltas = text.match(/.{1,4}/g) ?? [];
    await consumeCotEvents(iterate([
      ...deltas.map(delta => ({ type: 'thinking' as const, delta, blockId: 'reasoning-1' })),
      { type: 'done', terminationReason: 'normal' },
    ]), publisher, { detail: 'detailed' });

    const content = client.events
      .filter(event => event.event_type === 'REASONING_MESSAGE_CONTENT')
      .map(event => JSON.parse(event.content) as { delta: string });
    // Every character survives, in order — just fewer, larger appends.
    expect(content.map(part => part.delta).join('')).toBe(text);
    expect(content.length).toBeLessThan(deltas.length);
    const stamps = client.events.map(event => event.timestamp);
    expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
    expect(new Set(stamps).size).toBe(stamps.length);
  });
});

class FakeCotClient {
  continuations: Array<{originMessageId:string;cotId:string;replyInThread:boolean}> = [];
  async announceContinuation(originMessageId:string,ref:{cotId:string},replyInThread:boolean):Promise<void> {
    this.continuations.push({originMessageId,cotId:ref.cotId,replyInThread});
  }
  events: Array<{ event_type: string; content: string; timestamp: number }> = [];
  updateCalls: number[] = [];
  updateRefs: unknown[] = [];
  completed: string[] = [];
  completedRefs: unknown[] = [];
  createCalls: Array<{ chatId: string; originMessageId?: string }> = [];
  failUpdate: Error | undefined;
  failCreate: Error | undefined;
  createResult: Record<string, unknown> | undefined;
  maxContentBytes: number | undefined;

  async create(chatId: string, originMessageId?: string): Promise<Record<string, unknown>> {
    this.createCalls.push({ chatId, originMessageId });
    if (this.failCreate) throw this.failCreate;
    if (this.createResult) return this.createResult;
    const index = this.createCalls.length;
    return { cot_id: index === 1 ? 'cot_fake' : `cot_fake_${index}`, message_id: index === 1 ? 'om_cot_fake' : `om_cot_fake_${index}` };
  }

  async update(ref: unknown, events: readonly { event_type: string; content: string; timestamp: number }[]): Promise<void> {
    if (this.failUpdate) throw this.failUpdate;
    this.updateRefs.push(ref);
    this.updateCalls.push(events.length);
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
    this.completedRefs.push(_ref);
  }
}

async function* iterate(events: readonly AgentEvent[]): AsyncIterable<AgentEvent> {
  for (const event of events) yield event;
}
