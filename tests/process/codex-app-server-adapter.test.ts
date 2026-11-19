import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAppServerAdapter } from '../../src/agent/codex/app-server.js';
import type { AgentEvent } from '../../src/agent/types.js';

const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('CodexAppServerAdapter', () => {
  it.each([
    { method: 'thread/start', serviceTier: 'ultrafast' as const },
    { method: 'thread/resume', serviceTier: 'default' as const, threadId: 'thread-1' },
    { method: 'thread/fork', serviceTier: 'priority' as const, threadId: 'thread-1', forkSession: true },
  ])('passes $serviceTier to $method before starting work', async ({ method, ...options }) => {
    const fake = await createFakeAppServer();
    cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir })
      .run({ runId: 'speed', prompt: 'work', cwd: fake.dir, ...options });
    try {
      const iterator = run.events[Symbol.asyncIterator]();
      await iterator.next();
      if (!options.forkSession) expect(await run.steer?.('finish')).toBe(true);
      expect((await collect(iterator)).at(-1)).toMatchObject({ type: 'done' });
      expect(await run.waitForExit(1000)).toBe(true);
      const { requests } = JSON.parse(await readFile(fake.recordPath, 'utf8'));
      expect(requests.find((r: {method: string}) => r.method === method)?.params.serviceTier).toBe(options.serviceTier);
    } finally { await run.stop(); }
  });

  it('does not start inference if native Codex silently rejects the requested tier', async () => {
    const fake = await createFakeAppServer(false, 'complete', false, 'denySpeed');
    cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir })
      .run({ runId: 'speed-rejected', prompt: 'work', cwd: fake.dir, serviceTier: 'ultrafast' });
    try {
      expect((await run.events[Symbol.asyncIterator]().next()).value)
        .toMatchObject({ type: 'error', message: expect.stringContaining('Ultra Fast') });
      expect(await run.waitForExit(1000)).toBe(true);
      const { requests } = JSON.parse(await readFile(fake.recordPath, 'utf8'));
      expect(requests.some((r: {method: string}) => r.method === 'turn/start')).toBe(false);
    } finally { await run.stop(); }
  });

  it('rejects a fork without a source before spawning', () => {
    expect(() => new CodexAppServerAdapter({ binary: '/nonexistent', profileStateDir: '/tmp' }).run({
      runId: 'invalid-fork', prompt: 'objective', cwd: '/repo', forkSession: true,
    })).toThrow('fork requires a source threadId');
  });
  it('translates real MCP result citations before any final renderer', async () => {
    const fake = await createFakeAppServer(false, 'complete', false, 'normal', true);
    cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir })
      .run({ runId: 'citations', prompt: 'read the source', cwd: fake.dir });
    try {
      const iterator = run.events[Symbol.asyncIterator](); await iterator.next();
      await run.steer?.('finish');
      expect(await collect(iterator)).toContainEqual({ type: 'final_text', content: 'done[来源](https://example.org/reference)' });
      expect(await run.waitForExit(1000)).toBe(true);
    } finally { await run.stop(); }
  });

  it.each(['complete', 'blocked', 'paused', 'budgetLimited', 'usageLimited', 'cleared', 'stop'])(
    'keeps an active goal alive across turns, then handles %s', async (goalEnd) => {
      const fake = await createFakeAppServer(true, goalEnd);
      cleanups.push(fake.dir);
      const run = new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir })
        .run({ runId: 'goal-run', prompt: 'finish the goal', cwd: fake.dir });
      try {
        const iterator = run.events[Symbol.asyncIterator]();
        await iterator.next();
        expect(await run.steer?.('continue')).toBe(true);
        const progress: AgentEvent[] = [];
        while (true) {
          const next = await iterator.next();
          expect(next.done).toBe(false);
          expect(next.value.type).not.toBe('done');
          progress.push(next.value);
          if (next.value.type === 'thinking' && next.value.delta === 'second turn') break;
        }
        expect(progress).toContainEqual({ type: 'text', delta: 'done' });
        expect(await run.waitForExit(20)).toBe(false);
        if (goalEnd === 'stop') await run.stop();
        else expect(await run.steer?.('finish')).toBe(true);
        expect((await collect(iterator)).at(-1)).toMatchObject({
          type: 'done', terminationReason: goalEnd === 'stop' ? 'interrupted' : 'normal',
        });
        expect(await run.waitForExit(1_000)).toBe(true);
        const record = JSON.parse(await readFile(fake.recordPath, 'utf8'));
        expect(record.requests.filter((r: { method: string }) => r.method === 'turn/steer')
          .map((r: { params: { expectedTurnId: string } }) => r.params.expectedTurnId))
          .toEqual(goalEnd === 'stop' ? ['turn-1'] : ['turn-1', 'turn-2']);
        if (goalEnd === 'stop') expect(record.requests).toContainEqual(expect.objectContaining({
          method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'turn-2' },
        }));
      } finally {
        await run.stop();
      }
    },
  );

  it.each([false, true])('stops a safety-blocked thread before resume/fork/start (fork=%s)', async (forkSession) => {
    const fake = await createFakeAppServer(false, 'complete', true);
    cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({binary:fake.path,profileStateDir:fake.dir})
      .run({runId:'blocked-run',prompt:'continue',cwd:fake.dir,threadId:'thread-1',forkSession});
    try {
      const events = await collect(run.events[Symbol.asyncIterator]());
      expect(events.at(-1)).toMatchObject({type:'error',code:'misalignment_policy_violation'});
      if (forkSession) expect(events.some(event => event.type === 'system')).toBe(false);
      expect(await run.waitForExit(1000)).toBe(true);
      const record = JSON.parse(await readFile(fake.recordPath,'utf8'));
      expect(record.requests.map((r:{method:string})=>r.method))
        .toEqual(['initialize','initialized','thread/read','thread/turns/list','thread/turns/list']);
    } finally { await run.stop(); }
  });

  it('forks context into a new native thread without resuming or modifying the source', async () => {
    const fake = await createFakeAppServer(); cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({binary:fake.path,profileStateDir:fake.dir})
      .run({runId:'fork-run',prompt:'scheduled objective',cwd:fake.dir,threadId:'thread-1',forkSession:true});
    try {
      const events = await collect(run.events[Symbol.asyncIterator]());
      expect(events).toContainEqual({ type: 'system', threadId: 'thread-fork' });
      expect(events.at(-1)).toMatchObject({ type: 'done', threadId: 'thread-fork' });
      expect(await run.waitForExit(1000)).toBe(true);
      const record = JSON.parse(await readFile(fake.recordPath, 'utf8'));
      expect(record.requests.map((r: {method:string}) => r.method))
        .toEqual(['initialize','initialized','thread/read','thread/turns/list','thread/turns/list','thread/fork','turn/start']);
      expect(record.requests.find((r: {method:string}) => r.method === 'thread/fork').params)
        .toMatchObject({threadId:'thread-1',excludeTurns:true,cwd:fake.dir});
      expect(record.requests.at(-1).params.threadId).toBe('thread-fork');
    } finally { await run.stop(); }
  });

  it.each(['forkError', 'sameForkId'])('fails closed on %s without falling back to the source', async history => {
    const fake = await createFakeAppServer(false, 'complete', false, history); cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({binary:fake.path,profileStateDir:fake.dir})
      .run({runId:'fork-failed',prompt:'scheduled objective',cwd:fake.dir,threadId:'thread-1',forkSession:true});
    try {
      const events = await collect(run.events[Symbol.asyncIterator]());
      expect(events.at(-1)).toMatchObject({type:'error'});
      expect(events.some(event => event.type === 'system')).toBe(false);
      expect(await run.waitForExit(1000)).toBe(true);
      const record = JSON.parse(await readFile(fake.recordPath, 'utf8'));
      expect(record.requests.some((r: {method:string}) => ['thread/start','thread/resume','turn/start'].includes(r.method))).toBe(false);
    } finally { await run.stop(); }
  });

  it('reads an ordinary thread then resumes it normally', async () => {
    const fake=await createFakeAppServer(); cleanups.push(fake.dir);
    const run=new CodexAppServerAdapter({binary:fake.path,profileStateDir:fake.dir})
      .run({runId:'resume-run',prompt:'ordinary work',cwd:fake.dir,threadId:'thread-1'});
    try {
      const it=run.events[Symbol.asyncIterator](); await it.next();
      expect(await run.steer?.('finish')).toBe(true);
      expect((await collect(it)).at(-1)).toMatchObject({type:'done'});
      await run.waitForExit(1000);
      const record=JSON.parse(await readFile(fake.recordPath,'utf8'));
      expect(record.requests.map((r:{method:string})=>r.method).slice(0,7))
        .toEqual(['initialize','initialized','thread/read','thread/turns/list','thread/turns/list','thread/resume','turn/start']);
      expect(record.requests.find((r:{method:string})=>r.method==='thread/read').params.includeTurns).not.toBe(true);
      expect(record.requests.filter((r:{method:string})=>r.method==='thread/turns/list').map((r:{params:unknown})=>r.params))
        .toEqual([
          {threadId:'thread-1',limit:100,sortDirection:'desc',itemsView:'notLoaded'},
          {threadId:'thread-1',limit:100,sortDirection:'desc',itemsView:'notLoaded',cursor:'older'},
        ]);
      expect(record.requests.find((r:{method:string})=>r.method==='thread/resume').params.excludeTurns).toBe(true);
    } finally { await run.stop(); }
  });

  it.each(['malformed', 'invalidTurn', 'cycle', 'readError', 'wrongThread'].flatMap(history => [false, true].map(forkSession => ({history, forkSession}))))(
    'does not resume/fork when paginated history is $history (fork=$forkSession)', async ({history, forkSession}) => {
      const fake = await createFakeAppServer(false, 'complete', false, history);
      cleanups.push(fake.dir);
      const run = new CodexAppServerAdapter({binary:fake.path,profileStateDir:fake.dir})
        .run({runId:'incomplete-run',prompt:'continue',cwd:fake.dir,threadId:'thread-1',forkSession});
      try {
        expect((await collect(run.events[Symbol.asyncIterator]())).at(-1)).toMatchObject({type:'error'});
        expect(await run.waitForExit(1000)).toBe(true);
        const record=JSON.parse(await readFile(fake.recordPath,'utf8'));
        expect(record.requests.some((r:{method:string})=>['thread/resume','thread/fork','turn/start'].includes(r.method))).toBe(false);
        expect(record.requests.length).toBeLessThanOrEqual(5);
      } finally { await run.stop(); }
    },
  );

  it('steers images into the existing turn without interrupting or starting a new one', async () => {
    const fake = await createFakeAppServer();
    cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'rich-steer', prompt: 'initial', cwd: fake.dir,
    });
    const iterator = run.events[Symbol.asyncIterator]();
    await iterator.next();
    expect(run.followUpMode).toBe('queue');
    expect(await run.steer?.('inspect this', ['/tmp/verified.png'])).toBe(true);
    await collect(iterator);
    expect(await run.waitForExit(1_000)).toBe(true);
    const record = JSON.parse(await readFile(fake.recordPath, 'utf8'));
    expect(record.requests.filter((r: { method: string }) => r.method === 'turn/steer')).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ threadId: 'thread-1', expectedTurnId: 'turn-1',
        input: [{ type: 'text', text: 'inspect this' }, { type: 'localImage', path: '/tmp/verified.png' }],
      }) }),
    ]);
    expect(record.requests.filter((r: { method: string }) => r.method === 'turn/start')).toHaveLength(1);
    expect(record.requests.some((r: { method: string }) => r.method === 'turn/interrupt')).toBe(false);
  });

  it('steers an active turn and streams commands, files, commentary, and final text', async () => {
    const fake = await createFakeAppServer();
    cleanups.push(fake.dir);
    const run = new CodexAppServerAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'danger-full-access',
      reasoningSummary: 'detailed',
    }).run({
      runId: 'run-1',
      model: 'deepseek-flash', modelProvider: 'deepseek_native', reasoningEffort: 'max',
      modelCatalog: '/home/sher/.codex/models.json',
      prompt: 'initial request',
      cwd: fake.dir,
      sandbox: 'danger-full-access',
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'thread-1' },
    });
    expect(await run.steer?.('new direction')).toBe(true);

    const events = await collect(iterator);
    expect(events).toContainEqual({
      type: 'tool_use',
      id: 'command-1',
      name: 'command_execution',
      input: { command: 'pwd' },
    });
    expect(events).toContainEqual({
      type: 'tool_use',
      id: 'patch-1',
      name: 'FileChange',
      input: { changes: [{ path: 'src/a.ts', kind: 'update' }] },
    });
    expect(events).toContainEqual({ type: 'text', delta: 'working on the steer\n\n', progressId: 'message-1' });
    expect(events).toContainEqual({
      type: 'thinking',
      delta: 'I will verify the current behavior before changing it.',
      blockId: JSON.stringify(['turn-1', 'reasoning-1', 0]),
    });
    expect(events.filter(e => e.type === 'thinking').map(e => e.blockId)).toEqual([
      JSON.stringify(['turn-1', 'reasoning-1', 0]),
      JSON.stringify(['turn-1', 'reasoning-1', 0]),
      JSON.stringify(['turn-1', 'reasoning-1', 1]),
      JSON.stringify(['turn-1', 'reasoning-2', 0]),
      JSON.stringify(['turn-1', 'reasoning-3', 0]),
    ]);
    expect(events.filter(e => e.type === 'thinking').at(-1)).toEqual({
      type: 'thinking',
      delta: 'Raw reasoning from a provider without summaries.',
      blockId: JSON.stringify(['turn-1', 'reasoning-3', 0]),
    });
    expect(events).toContainEqual({ type: 'final_text', content: 'done' });
    expect(events.at(-1)).toEqual({
      type: 'done',
      threadId: 'thread-1',
      terminationReason: 'normal',
    });
    expect(await run.waitForExit(1_000)).toBe(true);

    const record = JSON.parse(await readFile(fake.recordPath, 'utf8')) as {
      argv: string[];
      requests: Array<{ method: string; params?: Record<string, unknown> }>;
    };
    expect(record.requests.find(r => r.method === 'thread/start')?.params).toMatchObject({
      model: 'deepseek-flash', modelProvider: 'deepseek_native', config: { model_reasoning_effort: 'max' },
    });
    expect(record.requests.find(r => r.method === 'turn/start')?.params?.effort).toBe('max');
    expect(record.argv).toContain('app-server');
    expect(record.argv).toContain('--stdio');
    // Without the catalog Codex treats the routed slug as an unknown model.
    expect(record.argv).toContain('model_catalog_json="/home/sher/.codex/models.json"');
    expect(record.requests.map((request) => request.method)).toContain('turn/steer');
    const initialInput = record.requests.find(
      (request) => request.method === 'turn/start',
    )?.params?.input as Array<{ type: string; text?: string }>;
    expect(
      record.requests.find((request) => request.method === 'turn/start')?.params?.summary,
    ).toBe('detailed');
    expect(initialInput[0]?.text).toContain('# lark-channel-bridge 运行约定');
    expect(initialInput[0]?.text).toContain('initial request');
    expect(
      record.requests.find((request) => request.method === 'turn/steer')?.params?.input,
    ).toEqual([{ type: 'text', text: 'new direction' }]);
  });
});

async function collect(iterator: AsyncIterator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  while (true) {
    const next = await iterator.next();
    if (next.done) return events;
    events.push(next.value);
  }
}

async function createFakeAppServer(goal = false, goalEnd = 'complete', safetyBlocked = false, history = 'normal', citations = false): Promise<{
  dir: string;
  path: string;
  recordPath: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-app-server-test-'));
  const path = join(dir, 'fake-codex.mjs');
  const recordPath = join(dir, 'record.json');
  await writeFile(
    path,
    `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const requests = [];
let turnId = 'turn-1';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  requests.push(message);
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' } });
  } else if (message.method === 'thread/read') {
    if (message.params.includeTurns) return send({id:message.id,error:{code:-32000,message:'full history hydration is too slow'}});
    send({id:message.id,result:{thread:{id:${JSON.stringify(history === 'wrongThread' ? 'wrong-thread' : 'thread-1')},turns:[]}}});
  } else if (message.method === 'thread/turns/list') {
    if (${history === 'readError'} && message.params.cursor) return send({id:message.id,error:{code:-32000,message:'history unavailable'}});
    const older = Boolean(message.params.cursor);
    const data = ${history === 'malformed'} ? null : ${history === 'invalidTurn'} ? [null] : older
      ? ${safetyBlocked ? JSON.stringify([{id:'old-turn',status:'failed',error:{message:'provider stopped this conversation',codexErrorInfo:'misalignmentPolicyViolation'}}]) : '[]'}
      : [{id:'recent-turn',status:'completed',error:null,items:[]}];
    send({id:message.id,result:{data,nextCursor:!older || ${history === 'cycle'} ? 'older' : null}});
  } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
    send({ id: message.id, result: { thread: { id: 'thread-1' }, model: message.params.model, modelProvider: message.params.modelProvider, reasoningEffort: message.params.config?.model_reasoning_effort, serviceTier: ${history === 'denySpeed'} ? null : message.params.serviceTier } });
  } else if (message.method === 'thread/fork') {
    if (${history === 'forkError'}) return send({id:message.id,error:{code:-32000,message:'fork unavailable'}});
    send({id:message.id,result:{thread:{id:${JSON.stringify(history === 'sameForkId' ? 'thread-1' : 'thread-fork')}},serviceTier:message.params.serviceTier}});
  } else if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'turn-1' } } });
    if (message.params.threadId === 'thread-fork') send({method:'turn/completed',params:{threadId:'thread-fork',turn:{id:'turn-1',status:'completed'}}});
    if (${safetyBlocked}) send({method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-1',status:'failed',error:{message:'provider safety stop',codexErrorInfo:'misalignmentPolicyViolation'}}}});
  } else if (message.method === 'turn/interrupt') {
    send({ id: message.id, result: {} });
    send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: turnId, status: 'interrupted' } } });
  } else if (message.method === 'turn/steer') {
    if (turnId === 'turn-2') {
      send({ id: message.id, result: { turnId } });
      send({ method: ${JSON.stringify(goalEnd === 'cleared' ? 'thread/goal/cleared' : 'thread/goal/updated')}, params: { threadId: 'thread-1', turnId, goal: { status: ${JSON.stringify(goalEnd)} } } });
      send({ method: 'item/completed', params: { threadId: 'thread-1', turnId, item: { id: 'final', type: 'agentMessage', text: 'all verified', phase: 'final_answer' } } });
      send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: turnId, status: 'completed' } } });
      return;
    }
    if (!${goal}) send({ id: message.id, result: { turnId: 'turn-1' } });
    send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'reasoning-1', summaryIndex: 0, delta: 'I will verify the current behavior before changing it.' } });
    for (const [itemId, summaryIndex, delta] of [['reasoning-1', 0, ' More.'], ['reasoning-1', 1, 'Next paragraph'], ['reasoning-2', 0, 'Next item']]) {
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId, summaryIndex, delta } });
    }
    send({ method: 'item/reasoning/textDelta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'reasoning-3', contentIndex: 0, delta: 'Raw reasoning from a provider without summaries.' } });
    send({ method: 'item/started', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'command-1', type: 'commandExecution', command: 'pwd', status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'command-1', type: 'commandExecution', command: 'pwd', aggregatedOutput: '/repo\\n', exitCode: 0, status: 'completed' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'patch-1', type: 'fileChange', changes: [{ path: 'src/a.ts', kind: 'update' }], status: 'completed' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'message-1', type: 'agentMessage', text: 'working on the steer', phase: 'commentary' } } });
    if (${citations}) send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'web-result', type: 'mcpToolCall', result: { content: [{ type: 'text', text: ${JSON.stringify('Reference (https://example.org/reference)\n【turn42view0】 [wordlim: 200]')} }] } } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'message-2', type: 'agentMessage', text: ${JSON.stringify(citations ? 'done\uE200cite\uE202turn42view0\uE201' : 'done')}, phase: 'final_answer' } } });
    if (${goal}) send({ method: 'thread/goal/updated', params: { threadId: 'thread-1', turnId, goal: { status: 'active' } } });
    send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    if (${goal}) {
      turnId = 'turn-2';
      send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: turnId, status: 'inProgress' } } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thread-1', turnId, delta: 'second turn' } });
      // A steer acknowledgement can arrive after the native next turn has started.
      send({ id: message.id, result: { turnId: 'turn-1' } });
    }
  }
});
rl.on('close', () => {
  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv: process.argv.slice(2), requests }));
});
`,
    'utf8',
  );
  await chmod(path, 0o755);
  return { dir, path, recordPath };
}
