import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter, listAgyModels } from '../../src/agent/agy';
import type { AgentEvent } from '../../src/agent/types';
import { forwardCommentary } from '../../src/bot/commentary';

const dirs: string[] = [];
const progressServer = {
  name: 'lark-bridge-progress', command: process.execPath,
  args: [expect.stringMatching(/agy-progress-mcp\.mjs$/)],
};
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('native Antigravity ACP', () => {
  it('lists available Gemini and Opus models with their own efforts, without inference or auto-approval', async () => {
    const h = await fixture();
    const catalog = await listAgyModels(h.binary);
    expect(catalog.map(m => m.model)).toEqual([
      'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5',
    ]);
    expect(catalog.find(m => m.model === 'claude-opus-5-5')).toMatchObject({
      modelProvider: 'agy', efforts: ['low', 'medium', 'high'], defaultEffort: 'high',
    });
    expect(catalog.find(m => m.model === 'gemini-4-carbon')?.efforts)
      .toEqual(['low', 'medium', 'high']);
    expect(catalog.find(m => m.model === 'gemini-4-neon')?.efforts).toContain('xhigh');
    const calls = await h.calls();
    expect(calls[0]).toMatchObject({ argv: expect.not.arrayContaining(['--dangerously-skip-permissions']) });
    expect(calls.map(c => c.method)).not.toContain('session/prompt');
    expect(calls.at(-1)?.method).toBe('session/close');
  });

  it('resumes its own session, selects the exact model, and ignores hidden updates', async () => {
    const h = await fixture();
    const events = await collect(h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
      reasoningEffort: 'high', prompt: 'current-scope text', sessionId: 'agy-previous', sandbox: 'danger-full-access' }));
    expect(events).toEqual([
      { type: 'progress', delta: 'AGY 会话已就绪，开始处理请求。' },
      { type: 'system', sessionId: 'agy-previous', model: 'gemini-4-neon' },
      { type: 'final_text', content: 'test reply' },
      { type: 'done', sessionId: 'agy-previous', terminationReason: 'normal' },
    ]);
    const calls = await h.calls();
    expect(calls[0]).toMatchObject({ argv: expect.arrayContaining(['acp', '--sandbox', '--dangerously-skip-permissions']) });
    expect(calls.find(call => call.method === 'session/resume')?.params).toMatchObject({
      sessionId: 'agy-previous', cwd: h.cwd, mcpServers: [progressServer],
    });
    expect(calls).toContainEqual({ method: 'session/prompt', params: {
      sessionId: 'agy-previous', prompt: [
        { type: 'text', text: expect.stringContaining('report_progress') },
        { type: 'text', text: 'current-scope text' },
      ],
    } });
  });

  it('replies with only completed, distinct milestones in the source topic while the ACP turn is still open', async () => {
    const h = await fixture('commentary');
    const run = h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-carbon',
      prompt: 'check the sample records', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const events: AgentEvent[] = [];
    const replies: { path: string; inThread: boolean; content: string }[] = [];
    const sink = { async request(path: string, init?: RequestInit) {
      const body = JSON.parse(String(init?.body));
      replies.push({ path, inThread: body.reply_in_thread,
        content: JSON.parse(body.content).zh_cn.content[0][0].text });
      return { message_id: 'om_progress_' + replies.length };
    } };
    const drain = (async () => {
      for await (const event of forwardCommentary(run.events, sink, 'run', 'om_origin', true)) events.push(event);
    })();
    try {
      await vi.waitFor(() => expect(replies).toHaveLength(3), { timeout: 2_000 });
      expect(replies).toEqual([
        'The records disagree on the starting date.',
        'I traced the difference to a replaced record.',
        'The replacement is confirmed; I am checking its scope.',
      ].map(content => ({ path: '/open-apis/im/v1/messages/om_origin/reply', inThread: true, content })));
      expect(events.some(e => e.type === 'final_text')).toBe(false);

      await h.finishPrompt();
      await drain;
      expect(events.filter(e => e.type === 'final_text')).toEqual([{ type: 'final_text', content: 'test reply' }]);
      expect(events.filter(e => e.type === 'tool_use')).toHaveLength(1);
      expect(JSON.stringify(events)).not.toMatch(/private|another group|fourth milestone/);
      const calls = await h.calls();
      expect(calls.find(call => call.method === 'session/new')?.params).toMatchObject({
        cwd: h.cwd, mcpServers: [progressServer],
      });
    } finally {
      await run.stop();
      await drain;
    }
  });

  // Billed native inference, with isolated input files and a synthetic Lark sink.
  it.runIf(process.env.BRIDGE_TEST_NATIVE_AGENTS === '1')('sends a written checkpoint from native AGY before the final answer', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'bridge-acp-milestone-'));
    dirs.push(cwd);
    await writeFile(join(cwd, 'plan.txt'), 'Opening count: 36\n');
    await writeFile(join(cwd, 'ledger.txt'), 'Opening count: 34\n');
    await writeFile(join(cwd, 'correction.txt'), 'Confirmed final count: 35\n');
    const run = new AgyAdapter().run({ runId: 'native-milestone', cwd, model: 'gemini-4-carbon',
      reasoningEffort: 'low', sandbox: 'danger-full-access', stopGraceMs: 0,
      prompt: 'Isolated read-only test. Read plan.txt and ledger.txt first. When you find the mismatch, use '
        + 'report_progress to give me a brief update stating both counts before opening correction.txt. '
        + 'Then read correction.txt and reply with only the confirmed final count. Read only those three files.' });
    const replies: string[] = [];
    const order: string[] = [];
    const deadline = setTimeout(() => void run.stop(), 100_000);
    try {
      const sink = { async request(path: string, init?: RequestInit) {
        expect(path).toBe('/open-apis/im/v1/messages/om_synthetic/reply');
        const body = JSON.parse(String(init?.body));
        expect(body.reply_in_thread).toBe(true);
        replies.push(JSON.parse(body.content).zh_cn.content[0][0].text);
        order.push('commentary');
        return { message_id: 'om_synthetic_receipt' };
      } };
      for await (const evt of forwardCommentary(run.events, sink, run.runId, 'om_synthetic', true)) {
        if (evt.type === 'final_text') {
          expect(evt.content.trim()).toBe('35');
          order.push('final');
        }
        if (evt.type === 'error') throw new Error(evt.message);
      }
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain('36');
      expect(replies[0]).toContain('34');
      expect(order).toEqual(['commentary', 'final']);
    } finally {
      clearTimeout(deadline);
      await run.stop();
    }
  }, 105_000);

  it('never prompts if the upstream substitutes a model or refuses to resume', async () => {
    for (const [mode, id] of [['substitute', undefined], ['broken-session', 'agy-previous']] as const) {
      const h = await fixture(mode);
      const [result] = await collect(h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-hydrogen',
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
      await vi.waitFor(() => expect(events).toHaveLength(7), { timeout: 2_000 });
      const toolEvents = events.filter(event => event.type === 'tool_use' || event.type === 'tool_result');
      const [read, , other] = toolEvents;
      expect(events.filter(event => event.type === 'progress')).toEqual([
        { type: 'progress', delta: 'AGY 会话已就绪，开始处理请求。' },
        { type: 'progress', delta: 'AGY 正在执行任务步骤。' },
        { type: 'progress', delta: '已收到步骤结果，AGY 继续处理。' },
      ]);
      expect(read).toMatchObject({ type: 'tool_use', name: '读取文件', input: undefined });
      expect(other).toMatchObject({ type: 'tool_use', name: 'Antigravity 工具', input: undefined });
      if (read?.type !== 'tool_use' || other?.type !== 'tool_use') throw new Error('Expected tool starts');
      expect(read.id).not.toBe(other.id);
      expect(toolEvents[1]).toEqual({
        type: 'tool_result', id: read.id, output: '工具调用已完成', isError: false,
      });
      expect(toolEvents[3]).toEqual({
        type: 'tool_result', id: other.id, output: '工具调用失败', isError: true,
      });
      expect(JSON.stringify(events)).not.toContain('private');

      if (ending === 'complete') await h.finishPrompt();
      else await run.stop();
      await drain;
      expect(events.slice(7)).toEqual(ending === 'complete' ? [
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

  it('explains a stale unsupported Carbon effort without starting inference', async () => {
    const h = await fixture();
    const result = await collect(h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-carbon',
      reasoningEffort: 'xhigh', prompt: 'do not send', sandbox: 'danger-full-access' }));
    expect(result).toEqual([expect.objectContaining({
      type: 'error', code: 'agy_effort_unsupported',
      message: expect.stringContaining('可选档位：low、medium、high'),
    })]);
    expect((await h.calls()).map(c => c.method)).not.toContain('session/prompt');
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
      { cwd: h.cwd, mcpServers: [progressServer, {
        name: 'repository-memory', command: process.execPath,
        args: [expect.stringMatching(/agy-obsidian-mcp\.mjs$/), h.cwd, 'docs'],
      }] },
      { cwd: other, mcpServers: [progressServer] },
    ]);
  });

  it.each(['continue', 'revoked', 'stop', 'race'] as const)(
    'handles a pending follow-up after the current ACP tool: %s',
    async (outcome) => {
      const h = await fixture(outcome === 'race' ? 'follow-up-race' : 'follow-up');
      const run = h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
        prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 100 });
      const events: AgentEvent[] = [];
      const drain = (async () => {
        for await (const event of run.events) events.push(event);
      })();
      try {
        await vi.waitFor(() => expect(events.some(e => e.type === 'tool_use')).toBe(true));
        expect(run.steer).toBeTypeOf('function');
        let authorized = true;
        const admission = run.steer!('follow-up marker', undefined, () => authorized);
        expect((await h.calls()).some(c => c.method === 'session/cancel')).toBe(false);
        if (outcome === 'stop') {
          await run.stop();
          await expect(admission).resolves.toBe(false);
        } else {
          authorized = outcome !== 'revoked';
          await h.finishTool();
          await expect(admission).resolves.toBe(outcome === 'continue');
          if (outcome === 'revoked') await h.finishPrompt();
        }
        await drain;
        const calls = await h.calls();
        const prompts = calls.filter(c => c.method === 'session/prompt');
        expect(prompts).toHaveLength(outcome === 'continue' ? 2 : 1);
        if (outcome === 'continue') {
          expect(prompts[1]?.params).toMatchObject({ sessionId: 'agy-new', prompt: expect.arrayContaining([
            { type: 'text', text: expect.stringContaining('report_progress') },
            { type: 'text', text: 'follow-up marker' },
          ]) });
          expect(JSON.stringify(prompts[1]?.params)).not.toContain('original request');
          expect(calls.filter(c => c.method === 'session/cancel')).toHaveLength(1);
          expect(events.filter(e => e.type === 'final_text')).toEqual([
            { type: 'final_text', content: 'updated answer' },
          ]);
        }
        if (outcome === 'revoked') expect(calls.some(c => c.method === 'session/cancel')).toBe(false);
        if (outcome === 'race') {
          expect(calls.filter(c => c.method === 'session/cancel')).toHaveLength(1);
          expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
        }
      } finally {
        await run.stop();
        await drain;
      }
    },
  );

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
  const toolDone = join(cwd, 'finish-tool');
  await writeFile(log, '');
  await writeFile(binary, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { appendFileSync, existsSync } = require('node:fs');
const fault = ${JSON.stringify(fault)};
const log = ${JSON.stringify(log)};
const capture = v => appendFileSync(log, JSON.stringify(v) + '\\n');
capture({ argv: process.argv.slice(2) });
const pick = (id, currentValue, values) => ({ id, type: 'select', currentValue, options: values.map(value => ({ value })) });
let model = 'gemini-4-neon';
let thought = 'low';
let mode = 'plan';
const options = () => [
  pick('model', model, ['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-4-neon', 'claude-opus-5-5', 'gpt-only']),
  ['claude-opus-5-5', 'gemini-4-carbon'].includes(model) ? pick('thought_level', 'high', ['low', 'medium', 'high'])
    : pick('thought_level', thought, ['low', 'high', 'xhigh']),
  pick('mode', mode, ['default', 'plan']),
];
const emit = body => console.log(JSON.stringify({ jsonrpc: '2.0', ...body }));
let heldPrompt, toolReported = false;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  capture({ method, params });
  if (method === 'session/cancel' && heldPrompt && heldPrompt.sessionId === params.sessionId) {
    clearInterval(heldPrompt.timer);
    const oldId = heldPrompt.id;
    heldPrompt = undefined;
    emit({ id: oldId, result: { stopReason: fault === 'follow-up-race' ? 'end_turn' : 'cancelled' } });
    return;
  }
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
    if (fault === 'follow-up' || fault === 'follow-up-race') {
      if (params.prompt.some(part => part.text === 'follow-up marker')) {
        text(params.sessionId, 'agent_message_chunk', 'updated answer');
        return emit({ id, result: { stopReason: 'end_turn' } });
      }
      text(params.sessionId, 'agent_message_chunk', 'old partial answer');
      update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'held-tool', status: 'in_progress' });
      const timer = setInterval(() => {
        if (!toolReported && existsSync(${JSON.stringify(toolDone)})) {
          toolReported = true;
          update(params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'held-tool', status: 'completed' });
        }
        if (!existsSync(${JSON.stringify(finish)})) return;
        clearInterval(timer);
        heldPrompt = undefined;
        emit({ id, result: { stopReason: 'end_turn' } });
      }, 10);
      heldPrompt = { id, timer, sessionId: params.sessionId };
      return;
    }
    text('another-session', 'agent_message_chunk', 'other group');
    text(params.sessionId, 'agent_thought_chunk', 'private thought');
    text(params.sessionId, 'agent_message_chunk', 'test ');
    text(params.sessionId, 'agent_message_chunk', 'reply');
    result = { stopReason: 'end_turn' };
    if (fault === 'progress' || fault === 'commentary') {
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
      if (fault === 'progress') {
        update(params.sessionId, { ...read, toolCallId: 'tool-2', kind: 'private kind', status: 'failed' });
      } else {
        const name = 'mcp_lark-bridge-progress_report_progress';
        const report = (sessionId, toolCallId, message, status = 'completed') => {
          const event = { toolCallId, name, kind: 'other', title: 'private title',
            rawInput: { message, toolSummary: 'private summary' } };
          update(sessionId, { ...event, status: 'in_progress', sessionUpdate: 'tool_call' });
          update(sessionId, { ...event, status, sessionUpdate: 'tool_call_update' });
        };
        report('other-session', 'wrong-scope', 'another group');
        update(params.sessionId, { name, sessionUpdate: 'tool_call_update', toolCallId: 'unknown',
          status: 'completed', rawInput: { message: 'private untracked result' } });
        report(params.sessionId, 'failed', 'private rejected update', 'failed');
        report(params.sessionId, 'empty', '  ');
        report(params.sessionId, 'long', 'private '.repeat(80));
        report(params.sessionId, 'first', 'The records disagree on the starting date.');
        report(params.sessionId, 'first', 'private repeated call');
        report(params.sessionId, 'duplicate', ' The records disagree on the starting date. ');
        report(params.sessionId, 'second', 'I traced the difference to a replaced record.');
        report(params.sessionId, 'third', 'The replacement is confirmed; I am checking its scope.');
        report(params.sessionId, 'fourth', 'fourth milestone');
      }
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
    finishTool: () => writeFile(toolDone, ''),
    calls: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { method?: string; params?: unknown }),
  };
}
