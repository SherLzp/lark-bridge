import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAppServerAdapter } from '../../src/agent/codex/app-server.js';
import type { AgentEvent } from '../../src/agent/types.js';

const cleanups: string[] = [];
const transportError = {
  message: 'stream disconnected before completion: Transport error: network error: error decoding response body',
  // Codex 0.159.2 saves this actual transport error as "other".
  codexErrorInfo: 'other',
};

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('Codex transport recovery', () => {
  it('continues the saved thread without replaying the original request or its completed action', async () => {
    const fake = await createTransportServer();
    const run = new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir })
      .run({ runId: 'recovery-run', prompt: 'perform the requested action once', cwd: fake.dir,
        model: 'gpt-6.1-sol', modelProvider: 'hybrid', reasoningEffort: 'max' });
    try {
      const events = await collect(run.events);
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(events.filter(event => event.type === 'final_text')).toEqual([
        { type: 'final_text', content: 'recovered result' },
      ]);
      expect(events.some(event => event.type === 'text' && event.delta.includes('unconfirmed draft'))).toBe(false);
      expect(events.filter(event => event.type === 'tool_use')).toHaveLength(1);
      expect(await run.waitForExit(1_000)).toBe(true);
      const record = JSON.parse(await readFile(fake.recordPath, 'utf8'));
      const starts = record.requests.filter((request: { method: string }) => request.method === 'turn/start');
      expect(starts).toHaveLength(2);
      expect(record.requests.map((request: { method: string }) => request.method))
        .toEqual(['initialize', 'initialized', 'thread/start', 'turn/start', 'thread/read', 'thread/turns/list', 'turn/start']);
      expect(record.requests.find((request: { method: string }) => request.method === 'thread/read').params.includeTurns).not.toBe(true);
      expect(starts[1].params).toMatchObject({ threadId: 'thread-1', model: 'gpt-6.1-sol', effort: 'max' });
      expect(starts[1].params.clientUserMessageId).not.toBe(starts[0].params.clientUserMessageId);
      expect(starts[1].params.input[0].text).not.toContain('perform the requested action once');
      expect(await readFile(fake.actionPath, 'utf8')).toBe('executed once');
    } finally {
      await run.stop();
    }
  });

  it.each(['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts'])(
    'recovers the structured %s transport failure', async (code) => {
      const fake = await createTransportServer({ message: 'upstream disconnected', codexErrorInfo: { [code]: { httpStatusCode: null } } });
      const run = adapterRun(fake);
      try {
        expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
        expect(await starts(fake)).toHaveLength(2);
      } finally { await run.stop(); }
    },
  );

  it.each(['unauthorized', 'badRequest', 'usageLimitExceeded', 'contextWindowExceeded', 'sessionBudgetExceeded',
    'misalignmentPolicyViolation', 'cyberPolicy', 'serverOverloaded', 'sandboxError'])(
    'does not recover %s even if its text resembles a transport error', async (code) => {
      const fake = await createTransportServer({ ...transportError, codexErrorInfo: code });
      const run = adapterRun(fake);
      try {
        expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error' });
        expect(await starts(fake)).toHaveLength(1);
      } finally { await run.stop(); }
    },
  );

  it.each([401, 403, 404, 429])('does not retry a transport-shaped HTTP %s rejection', async (status) => {
    const fake = await createTransportServer({ message: 'rejected', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } } });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error', message: 'rejected' });
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('does not retry arbitrary errors or text that only contains the diagnostic', async () => {
    const fake = await createTransportServer({ ...transportError, message: `User mentioned: ${transportError.message}` });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error' });
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('stops after two recovery attempts and retains the real failure', async () => {
    const fake = await createTransportServer(transportError, 10);
    const run = adapterRun(fake);
    try {
      const events = await collect(run.events);
      expect(events.at(-1)).toMatchObject({ type: 'error', message: transportError.message });
      expect(events.filter(event => event.type === 'final_text')).toEqual([]);
      expect(events.filter(event => event.type === 'text' && event.delta.includes('unconfirmed draft'))).toEqual([]);
      expect(await starts(fake)).toHaveLength(3);
    } finally { await run.stop(); }
  }, 10_000);

  it('cancels recovery on stop and leaves a new user message to the existing steer fallback', async () => {
    const fake = await createTransportServer();
    const run = adapterRun(fake);
    try {
      const iterator = run.events[Symbol.asyncIterator]();
      while (true) {
        const next = await iterator.next();
        expect(next.done).toBe(false);
        if (next.value.type === 'text' && next.value.progressId?.includes('transport-recovery')) break;
      }
      expect(await run.steer?.('new user instruction')).toBe(false);
      await run.stop();
      const remaining: AgentEvent[] = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) remaining.push(next.value);
      expect(remaining.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it.each(['incomplete', 'wrongThread', 'wrongTurn', 'readError', 'notIdle', 'notLoaded', 'changedCompleted'])(
    'fails closed when recovery history is %s', async (history) => {
      const fake = await createTransportServer(transportError, 1, { history });
      const run = adapterRun(fake);
      try {
        expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error', message: transportError.message });
        expect(await starts(fake)).toHaveLength(1);
      } finally { await run.stop(); }
    },
  );

  it('does not continue when the saved error has changed to a quota failure', async () => {
    const fake = await createTransportServer(transportError, 1, { history: 'quota' });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error', message: 'quota exhausted' });
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('recovers Codex native post-failure systemError status when the saved turn is a transport failure', async () => {
    const fake = await createTransportServer(transportError, 1, { history: 'systemError' });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(await starts(fake)).toHaveLength(2);
    } finally { await run.stop(); }
  });

  it('does not bypass a safety stop found in saved history', async () => {
    const fake = await createTransportServer(transportError, 1, { history: 'safety' });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error', code: 'misalignment_policy_violation' });
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('recovers a confirmed final from saved history without starting another turn', async () => {
    const fake = await createTransportServer(transportError, 1, { history: 'completed' });
    const run = adapterRun(fake);
    try {
      const events = await collect(run.events);
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(events.filter(event => event.type === 'final_text')).toEqual([{ type: 'final_text', content: 'saved completed result' }]);
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('follows a still-active saved turn instead of resubmitting work', async () => {
    const fake = await createTransportServer(transportError, 1, { history: 'active' });
    const run = adapterRun(fake);
    try {
      const events = await collect(run.events);
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(events.filter(event => event.type === 'final_text')).toEqual([{ type: 'final_text', content: 'existing active result' }]);
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('keeps native goal continuation alive after recovering a saved completed turn', async () => {
    const fake = await createTransportServer(transportError, 1, { history: 'completed', savedGoal: true });
    const run = adapterRun(fake);
    try {
      const events = await collect(run.events);
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(events.filter(event => event.type === 'text')).toContainEqual({ type: 'text', delta: 'saved completed result' });
      expect(events.filter(event => event.type === 'final_text')).toEqual([{ type: 'final_text', content: 'native goal result' }]);
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('cancels the recovery timer if the app-server process exits', async () => {
    const fake = await createTransportServer(transportError, 1, { crashAfterFailure: true });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error' });
      expect(await run.waitForExit(1_000)).toBe(true);
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('lets Codex finish native retries without starting a duplicate turn', async () => {
    const fake = await createTransportServer(transportError, 1, { nativeRetry: true });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(await starts(fake)).toHaveLength(1);
    } finally { await run.stop(); }
  });

  it('ignores duplicate terminal notifications while recovery is pending', async () => {
    const fake = await createTransportServer(transportError, 1, { duplicateFailure: true });
    const run = adapterRun(fake);
    try {
      expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(await starts(fake)).toHaveLength(2);
    } finally { await run.stop(); }
  });
});

function adapterRun(fake: { path: string; dir: string }) {
  return new CodexAppServerAdapter({ binary: fake.path, profileStateDir: fake.dir })
    .run({ runId: 'transport-run', prompt: 'perform the requested action once', cwd: fake.dir });
}

async function starts(fake: { recordPath: string }) {
  const record = JSON.parse(await readFile(fake.recordPath, 'utf8'));
  return record.requests.filter((request: { method: string }) => request.method === 'turn/start');
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

async function createTransportServer(error: Record<string, unknown> = transportError, failures = 1,
  options: { history?: string; nativeRetry?: boolean; duplicateFailure?: boolean; savedGoal?: boolean; crashAfterFailure?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-transport-test-'));
  cleanups.push(dir);
  const path = join(dir, 'fake-codex.mjs');
  const recordPath = join(dir, 'record.json');
  const actionPath = join(dir, 'action.txt');
  await writeFile(path, `#!${process.execPath}
import { renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const requests = [];
const error = ${JSON.stringify(error)};
const options = ${JSON.stringify(options)};
let turnCount = 0;
let savedTurn;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const save = () => {
  writeFileSync(${JSON.stringify(recordPath + '.tmp')}, JSON.stringify({ requests, turnCount }));
  renameSync(${JSON.stringify(recordPath + '.tmp')}, ${JSON.stringify(recordPath)});
};
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  const message = JSON.parse(line);
  requests.push(message);
  save();
  if (message.method === 'initialize') send({ id: message.id, result: {} });
  else if (message.method === 'thread/start') send({ id: message.id, result: {
    thread: { id: 'thread-1' }, model: message.params.model, modelProvider: message.params.modelProvider,
    reasoningEffort: message.params.config?.model_reasoning_effort,
  } });
  else if (message.method === 'thread/read' || message.method === 'thread/turns/list') {
    if (message.params.includeTurns || message.params.itemsView === 'full') return send({id:message.id,error:{code:-32000,message:'full history hydration is too slow'}});
    if (options.history === 'readError') return send({ id: message.id, error: { code: -32000, message: 'history unavailable' } });
    let turn = savedTurn;
    let status = 'idle';
    let turns;
    if (options.history === 'wrongTurn') turn = { ...turn, id: 'unrelated-turn' };
    if (options.history === 'quota') turn = { ...turn, error: { message: 'quota exhausted', codexErrorInfo: 'usageLimitExceeded' } };
    if (options.history === 'completed' || options.history === 'changedCompleted') turn = { ...turn, status: 'completed', error: null,
      items: [{ id: 'saved-final', type: 'agentMessage', phase: 'final_answer', text: 'saved completed result' }] };
    if (options.history === 'changedCompleted' && message.params.itemsView === 'summary') turn = {...turn,id:'unrelated-turn'};
    if (options.history === 'notIdle') status = 'active';
    if (options.history === 'notLoaded') status = 'notLoaded';
    if (options.history === 'systemError') status = 'systemError';
    if (options.history === 'active') {
      turn = { ...turn, status: 'inProgress', error: null };
      status = 'active';
      if (message.method === 'thread/turns/list') setTimeout(() => {
        const final = { id: 'active-final', type: 'agentMessage', phase: 'final_answer', text: 'existing active result' };
        send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: turn.id, item: final } });
        send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { ...turn, status: 'completed', items: [final] } } });
      }, 20);
    }
    turns = [turn];
    if (options.history === 'incomplete') turns = null;
    if (options.history === 'safety') turns.unshift({ id: 'blocked-turn', status: 'failed', items: [],
      error: { message: 'provider safety stop', codexErrorInfo: 'misalignmentPolicyViolation' } });
    send({ id: message.id, result: message.method === 'thread/read'
      ? {thread:{id:options.history === 'wrongThread' ? 'unrelated-thread' : 'thread-1',status:{type:status},turns:[]}}
      : {data:turns?.toReversed().map(t=>message.params.itemsView === 'notLoaded' ? {...t,items:[]} : t) ?? null,nextCursor:null} });
    if (options.savedGoal && message.params.itemsView === 'summary') setTimeout(() => {
      const id = 'goal-native-turn';
      send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id, status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: id,
        item: { id: 'goal-final', type: 'agentMessage', phase: 'final_answer', text: 'native goal result' } } });
      send({ method: 'thread/goal/updated', params: { threadId: 'thread-1', goal: { status: 'complete' } } });
      send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id, status: 'completed' } } });
    }, 20);
  }
  else if (message.method === 'turn/start') {
    const turnId = 'turn-' + ++turnCount;
    const failed = !options.nativeRetry && turnCount <= ${failures};
    const items = [];
    send({ id: message.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: turnId, status: 'inProgress' } } });
    if (options.savedGoal) send({ method: 'thread/goal/updated', params: { threadId: 'thread-1', goal: { status: 'active' } } });
    if (options.nativeRetry) send({ method: 'error', params: { threadId: 'thread-1', turnId, willRetry: true, error } });
    if (turnCount === 1) {
      writeFileSync(${JSON.stringify(actionPath)}, 'executed once', { flag: 'wx' });
      const command = { id: 'action-1', type: 'commandExecution', command: 'write the requested artifact',
        status: 'completed', aggregatedOutput: 'executed once', exitCode: 0 };
      send({ method: 'item/started', params: { threadId: 'thread-1', turnId, item: { ...command, status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId: 'thread-1', turnId, item: command } });
      items.push(command);
    }
    const final = { id: 'final-' + turnCount, type: 'agentMessage', phase: 'final_answer',
      text: failed ? 'unconfirmed draft' : 'recovered result' };
    items.push(final);
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId, item: final } });
    savedTurn = { id: turnId, status: failed ? 'failed' : 'completed', error: failed ? error : null, items };
    if (failed) send({ method: 'error', params: { threadId: 'thread-1', turnId, willRetry: false, error } });
    send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: savedTurn } });
    if (failed && options.duplicateFailure) send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: savedTurn } });
    save();
    if (options.crashAfterFailure) setTimeout(() => process.exit(1), 50);
  }
});
rl.on('close', save);
`, 'utf8');
  await chmod(path, 0o755);
  return { dir, path, recordPath, actionPath };
}
