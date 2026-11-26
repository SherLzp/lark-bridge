import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter, listAgyModels } from '../../src/agent/agy';
import type { AgentEvent } from '../../src/agent/types';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('native Antigravity ACP', () => {
  it('lists the three Gemini models without inference or automatic permissions', async () => {
    const h = await fixture();
    expect((await listAgyModels(h.binary)).map(m => m.model)).toEqual([
      'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon',
    ]);
    const calls = await h.calls();
    expect(calls[0]).toMatchObject({ argv: expect.not.arrayContaining(['--dangerously-skip-permissions']) });
    expect(calls.map(c => c.method)).toEqual([undefined, 'initialize', 'session/new', 'session/close']);
  });

  it('resumes its own session, selects the exact model, and ignores hidden updates', async () => {
    const h = await fixture();
    const events = await collect(h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
      reasoningEffort: 'high', prompt: 'current-scope text', sessionId: 'agy-previous', sandbox: 'danger-full-access' }));
    expect(events).toEqual([
      { type: 'system', sessionId: 'agy-previous', model: 'gemini-4-neon' },
      { type: 'final_text', content: 'test reply' },
      { type: 'done', sessionId: 'agy-previous', terminationReason: 'normal' },
    ]);
    const calls = await h.calls();
    expect(calls[0]).toMatchObject({ argv: expect.arrayContaining(['acp', '--sandbox', '--dangerously-skip-permissions']) });
    expect(calls).toContainEqual({ method: 'session/resume', params: {
      sessionId: 'agy-previous', cwd: h.cwd, mcpServers: [],
    } });
    expect(calls).toContainEqual({ method: 'session/prompt', params: {
      sessionId: 'agy-previous', prompt: [{ type: 'text', text: 'current-scope text' }],
    } });
  });

  it('never prompts if the upstream substitutes a model or refuses to resume', async () => {
    for (const [mode, id] of [['substitute', undefined], ['broken-session', 'agy-previous']] as const) {
      const h = await fixture(mode);
      const [result] = await collect(h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
        prompt: 'must not be sent', sessionId: id, sandbox: 'danger-full-access' }));
      expect(result).toMatchObject({ type: 'error' });
      expect(JSON.stringify(result)).not.toContain('private diagnostic');
      expect((await h.calls()).map(c => c.method)).not.toContain('session/prompt');
    }
  });

  it('rejects a restricted run before starting the CLI', async () => {
    const h = await fixture();
    expect(() => h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'restricted', sandbox: 'workspace-write' })).toThrow();
    expect(await h.calls()).toEqual([]);
  });
});

  it.each(['complete', 'cancel'] as const)('streams only safe tool states before %s', async (ending) => {
    const h = await fixture('progress');
    const run = h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'current-scope text', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const events: AgentEvent[] = [];
    const drain = (async () => {
      for await (const event of run.events) events.push(event);
    })();
    try {
      // The ACP prompt stays open until the test explicitly completes or cancels it.
      await vi.waitFor(() => expect(events).toHaveLength(4), { timeout: 2_000 });
      const [read, , other] = events;
      expect(read).toMatchObject({ type: 'tool_use', name: '读取文件', input: undefined });
      expect(other).toMatchObject({ type: 'tool_use', name: 'Antigravity 工具', input: undefined });
      if (read?.type !== 'tool_use' || other?.type !== 'tool_use') throw new Error('Expected tool starts');
      expect(read.id).not.toBe(other.id);
      expect(events[1]).toEqual({
        type: 'tool_result', id: read.id, output: '工具调用已完成', isError: false,
      });
      expect(events[3]).toEqual({
        type: 'tool_result', id: other.id, output: '工具调用失败', isError: true,
      });
      expect(JSON.stringify(events)).not.toContain('private');

      if (ending === 'complete') await h.finishPrompt();
      else await run.stop();
      await drain;
      expect(events.slice(4)).toEqual(ending === 'complete' ? [
        { type: 'system', sessionId: 'agy-new', model: 'gemini-4-neon' },
        { type: 'final_text', content: 'test reply' },
        { type: 'done', sessionId: 'agy-new', terminationReason: 'normal' },
      ] : [
        { type: 'error', message: 'AGY 已停止。', terminationReason: 'interrupted' },
      ]);
    } finally {
      await run.stop();
      await drain;
    }
  });

  it('attaches repository memory only in its configured workspace, including on resume', async () => {
    const h = await fixture();
    const other = await mkdtemp(join(tmpdir(), 'agy-other-workspace-'));
    dirs.push(other);
    const agent = new AgyAdapter({ binary: h.binary, memory: () => ({ workspace: h.cwd, vault: 'docs' }) });
    for (const cwd of [h.cwd, other]) {
      await collect(agent.run({ runId: 'run', cwd, model: 'gemini-4-neon',
        prompt: 'current-scope text', sessionId: 'agy-previous', sandbox: 'danger-full-access' }));
    }
    const resumes = (await h.calls()).filter(call => call.method === 'session/resume');
    expect(resumes.map(call => call.params)).toMatchObject([
      { cwd: h.cwd, mcpServers: [{
        name: 'repository-memory', command: process.execPath,
        args: [expect.stringMatching(/agy-obsidian-mcp\.mjs$/), h.cwd, 'docs'],
      }] },
      { cwd: other, mcpServers: [] },
    ]);
  });

async function collect(run: ReturnType<AgyAdapter['run']>): Promise<AgentEvent[]> {
  const result: AgentEvent[] = [];
  for await (const event of run.events) result.push(event);
  expect(await run.waitForExit(2_000)).toBe(true);
  return result;
}

async function fixture(fault?: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-acp-test-'));
  dirs.push(cwd);
  const log = join(cwd, 'calls.jsonl');
  const binary = join(cwd, 'agy.cjs');
  const finish = join(cwd, 'finish-prompt');
  await writeFile(log, '');
  await writeFile(binary, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { appendFileSync, existsSync } = require('node:fs');
const fault = ${JSON.stringify(fault)};
const log = ${JSON.stringify(log)};
const capture = v => appendFileSync(log, JSON.stringify(v) + '\\n');
capture({ argv: process.argv.slice(2) });
const pick = (id, currentValue, values) => ({ id, type: 'select', currentValue, options: values.map(value => ({ value })) });
let model = 'gemini-4-carbon';
let thought = 'low';
let mode = 'plan';
const options = () => [
  pick('model', model, ['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gpt-only']),
  pick('thought_level', thought, ['low', 'high']),
  pick('mode', mode, ['default', 'plan']),
];
const emit = body => console.log(JSON.stringify({ jsonrpc: '2.0', ...body }));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  capture({ method, params });
  if (typeof id !== 'number') return;
  let result = {};
  if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
  if (method === 'session/new') result = { sessionId: 'agy-new', configOptions: options() };
  if (method === 'session/resume') {
    if (fault === 'broken-session') return emit({ id, error: { code: -32603, message: 'private diagnostic' } });
    result = { configOptions: options() };
  }
  if (method === 'session/set_config_option') {
    switch (params.configId) {
      case 'model': if (fault !== 'substitute') model = params.value; break;
      case 'thought_level': thought = params.value; break;
      case 'mode': mode = params.value; break;
    }
    result = { configOptions: options() };
  }
  if (method === 'session/prompt') {
    const update = (sessionId, update) => emit({ method: 'session/update', params: { sessionId, update } });
    const text = (sessionId, sessionUpdate, text) => update(sessionId, { sessionUpdate, content: { type: 'text', text } });
    text('another-session', 'agent_message_chunk', 'other group');
    text(params.sessionId, 'agent_thought_chunk', 'private thought');
    text(params.sessionId, 'agent_message_chunk', 'test ');
    text(params.sessionId, 'agent_message_chunk', 'reply');
    result = { stopReason: 'end_turn' };
    if (fault === 'progress') {
      const read = { sessionUpdate: 'tool_call', toolCallId: 'private-id', kind: 'read',
        status: 'in_progress', title: 'private title', rawInput: { path: 'private path' } };
      const completed = { sessionUpdate: 'tool_call_update', toolCallId: read.toolCallId, status: 'completed',
        rawOutput: 'private output', content: [{ type: 'content', content: { type: 'text', text: 'private text' } }] };
      update('another-session', { ...read, toolCallId: 'other-session-tool' });
      update(params.sessionId, read);
      update(params.sessionId, read);
      update(params.sessionId, completed);
      update(params.sessionId, completed);
      update(params.sessionId, { ...completed, toolCallId: 'unstarted-tool' });
      update(params.sessionId, { ...read, toolCallId: 'tool-2', kind: 'private kind', status: 'failed' });
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(finish)})) return;
        clearInterval(timer);
        emit({ id, result });
      }, 10);
      return;
    }
  }
  emit({ id, result });
});
`);
  await chmod(binary, 0o700);
  return {
    cwd, binary, agent: new AgyAdapter({ binary }),
    finishPrompt: () => writeFile(finish, ''),
    calls: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { method?: string; params?: unknown }),
  };
}
