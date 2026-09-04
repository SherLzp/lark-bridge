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
    expect(events).toContainEqual({ type: 'text', delta: 'working on the steer' });
    expect(events).toContainEqual({
      type: 'thinking',
      delta: 'I will verify the current behavior before changing it.',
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
    expect(record.argv).toContain('app-server');
    expect(record.argv).toContain('--stdio');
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

async function createFakeAppServer(): Promise<{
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
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  requests.push(message);
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' } });
  } else if (message.method === 'thread/start') {
    send({ id: message.id, result: { thread: { id: 'thread-1' } } });
  } else if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'turn-1' } } });
  } else if (message.method === 'turn/steer') {
    send({ id: message.id, result: { turnId: 'turn-1' } });
    send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'reasoning-1', summaryIndex: 0, delta: 'I will verify the current behavior before changing it.' } });
    send({ method: 'item/started', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'command-1', type: 'commandExecution', command: 'pwd', status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'command-1', type: 'commandExecution', command: 'pwd', aggregatedOutput: '/repo\\n', exitCode: 0, status: 'completed' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'patch-1', type: 'fileChange', changes: [{ path: 'src/a.ts', kind: 'update' }], status: 'completed' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'message-1', type: 'agentMessage', text: 'working on the steer', phase: 'commentary' } } });
    send({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'message-2', type: 'agentMessage', text: 'done', phase: 'final_answer' } } });
    send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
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
