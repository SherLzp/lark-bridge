import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter, listAgyModels } from '../../src/agent/agy';
import type { AgentEvent } from '../../src/agent/types';
import { forwardCommentary } from '../../src/bot/commentary';
import { consumeCotEvents, CotPublisher } from '../../src/bot/cot';

const dirs: string[] = [];
// Synthetic 128×72 image: red left half, blue right half.
const VISUAL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAIAAAABICAIAAACx52pFAAAA0klEQVR4nO3RAQnAQADEsAl5AVMy/z7exGSUg0AVNM99z3Tnu9M9+UEA/UQAw+UHAfQTAQwHAACA6fKDAPqJAIYDAADAdPlBAP1EAMMBAABguvwggH4igOEAAAAwXX4QQD8RwHAAAACYLj8IoJ8IYDgAAABMlx8E0E8EMBwAAACmyw8C6CcCGA4AAADT5QcB9BMBDAcAAIDp8oMA+okAhgMAAMB0+UEA/UQAwwEAAGC6/CCAfiKA4QAAADBdfhBAPxHAcAAAAJguPwignwhgOABxP6U7upU1zUR7AAAAAElFTkSuQmCC', 'base64');
async function makeCachedImage(root: string, bytes: Buffer = VISUAL_PNG): Promise<string> {
  const file = join(root, createHash('sha256').update(bytes).digest('hex') + '.png');
  await writeFile(file, bytes);
  return file;
}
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
        { type: 'text', text: expect.stringMatching(/report_activity[\s\S]+report_progress/) },
        { type: 'text', text: 'current-scope text' },
      ],
    } });
  });

  it('passes the verified original pixels as a native ACP image block', async () => {
    const h = await fixture();
    const image = await makeCachedImage(h.cwd);
    const events = await collect(h.agent.run({ runId: 'image', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'inspect this image', images: [image], sandbox: 'danger-full-access' }));
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    const sent = (await h.calls()).find(call => call.method === 'session/prompt');
    expect(sent?.params).toMatchObject({ prompt: expect.arrayContaining([
      { type: 'text', text: 'inspect this image' },
      { type: 'image', mimeType: 'image/png', data: VISUAL_PNG.toString('base64') },
    ]) });
    expect(JSON.stringify(events)).not.toContain(VISUAL_PNG.toString('base64'));
  });

  it.each(['no-image-capability', 'no-link-capability', 'changed-cache', 'symlink-cache', 'authority-changed'] as const)(
    'does not send a partial text request if image admission fails: %s', async (mode) => {
      const h = await fixture(mode);
      const image = await makeCachedImage(h.cwd, mode === 'no-link-capability'
        ? Buffer.concat([VISUAL_PNG, Buffer.alloc(7 * 1024 * 1024)]) : VISUAL_PNG);
      if (mode === 'changed-cache') await writeFile(image, 'not original bytes');
      if (mode === 'symlink-cache') {
        const replacement = join(h.cwd, 'replacement.png');
        await writeFile(replacement, VISUAL_PNG);
        await rm(image);
        await symlink(replacement, image);
      }
      const events = await collect(h.agent.run({ runId: 'invalid-image', cwd: h.cwd, model: 'gemini-4-neon',
        prompt: 'must not send', images: [image], sandbox: 'danger-full-access',
        ...(mode === 'authority-changed' ? { stillAuthorized: () => false } : {}) }));
      expect(events.at(-1)).toMatchObject({ type: 'error' });
      if (mode === 'no-link-capability') expect(events.at(-1)).toMatchObject({ code: 'agy_image_link_unsupported' });
      expect((await h.calls()).some(c => c.method === 'session/prompt')).toBe(false);
    },
  );

  it('continues an admitted image on the same ACP session only after the live tool finishes', async () => {
    const h = await fixture('follow-up');
    const image = await makeCachedImage(h.cwd);
    const run = h.agent.run({ runId: 'image-follow-up', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const events: AgentEvent[] = [];
    const drain = (async () => { for await (const event of run.events) events.push(event); })();
    try {
      await vi.waitFor(() => expect(events.some(e => e.type === 'tool_use')).toBe(true));
      await expect(run.steer!('invalid image', [join(h.cwd, 'not-in-cache.png')])).rejects.toMatchObject({ code: 'agy_image_unavailable' });
      expect((await h.calls()).some(c => c.method === 'session/cancel')).toBe(false);
      const admitted = run.steer!('follow-up marker', [image], () => true);
      await h.finishTool();
      await expect(admitted).resolves.toBe(true);
      await drain;
      const prompts = (await h.calls()).filter(c => c.method === 'session/prompt');
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.params).toMatchObject({ sessionId: 'agy-new', prompt: expect.arrayContaining([
        { type: 'image', mimeType: 'image/png', data: VISUAL_PNG.toString('base64') },
      ]) });
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    } finally {
      await run.stop();
      await drain;
    }
  });

  it('steers a large verified image by reference after the tool checkpoint', async () => {
    const h = await fixture('follow-up');
    // Wire-only fixture to exercise the same size as a long image received from IM.
    const bytes = Buffer.concat([VISUAL_PNG, Buffer.alloc(7 * 1024 * 1024)]);
    const image = await makeCachedImage(h.cwd, bytes);
    const run = h.agent.run({ runId: 'linked-follow-up', cwd: h.cwd, model: 'gemini-4-carbon',
      prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const events: AgentEvent[] = [];
    const drain = (async () => { for await (const event of run.events) events.push(event); })();
    try {
      await vi.waitFor(() => expect(events.some(e => e.type === 'tool_use')).toBe(true));
      const receipt = run.steer!('follow-up marker', [image], () => true);
      await h.finishTool();
      expect(await receipt).toBe(true);
      await drain;
      const prompts = (await h.calls()).filter(c => c.method === 'session/prompt');
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.params).toMatchObject({ sessionId: 'agy-new', prompt: expect.arrayContaining([
        { type: 'resource_link', uri: pathToFileURL(await realpath(image)).href, mimeType: 'image/png', name: basename(image), size: bytes.length },
      ]) });
      expect(JSON.stringify(prompts[1])).not.toContain('"data"');
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    } finally {
      await run.stop();
      await drain;
    }
  });

  it.runIf(process.env.BRIDGE_TEST_NATIVE_AGENTS === '1')('reads actual synthetic pixels through the AGY adapter', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'bridge-native-vision-'));
    dirs.push(cwd);
    // An opt-in probe can supply a locally generated large synthetic PNG whose
    // top band is red on the left. This exercises the actual link carrier.
    const largeFixture = process.env.BRIDGE_TEST_LARGE_IMAGE_FIXTURE;
    const file = await makeCachedImage(cwd, largeFixture ? await readFile(largeFixture) : VISUAL_PNG);
    const run = new AgyAdapter({ mediaDir: cwd }).run({ runId: 'native-pixels', cwd,
      model: largeFixture ? 'gemini-4-carbon' : 'gemini-4-neon',
      reasoningEffort: 'low', prompt: largeFixture
        ? 'Inspect the linked synthetic picture with native vision. What color is the left half of the solid band at the top? Reply only with the English color word.'
        : 'What color is the left half of the attached image? Reply only with the English color word. Do not use tools.',
      images: [file], sandbox: 'danger-full-access', stopGraceMs: 0 });
    const deadline = setTimeout(() => void run.stop(), 85_000);
    try {
      const events = await collect(run);
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(events.find(e => e.type === 'final_text')).toMatchObject({ content: expect.stringMatching(/^\s*red[.!]?\s*$/i) });
      if (!largeFixture) expect(events.some(e => e.type === 'tool_use')).toBe(false);
    } finally {
      clearTimeout(deadline);
      await run.stop();
    }
  }, 90_000);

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
      expect(events.filter(e => e.type === 'activity')).toEqual([
        { type: 'activity', title: 'Checking date records', source: 'agent', detail: 'Compare the reporting periods before reconciling totals.' },
        { type: 'activity', title: 'Checking date records', source: 'agent', detail: 'The periods disagree, so check which version was replaced.' },
      ]);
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

  it('recognizes only the bridge publications inside AGY 1.5.26 MCP calls', async () => {
    const h = await fixture('wrapped-progress');
    const events = await collect(h.agent.run({ runId: 'wrapped', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'check the sample records', sandbox: 'danger-full-access' }));
    expect(events.filter(e => e.type === 'activity' || e.type === 'text')).toEqual([
      { type: 'activity', title: 'Checking dates', detail: 'Comparing both periods.', source: 'agent' },
      { type: 'text', delta: 'Dates confirmed.\n\n', progressId: 'agy-milestone-1' },
      { type: 'activity', title: 'Records checked', source: 'agent' },
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
  });

  it('does not add tool counts between the model’s public progress notes', async () => {
    const h = await fixture('rolling-activity');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const run = h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'check the sample records', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const events: AgentEvent[] = [];
    const drain = (async () => {
      for await (const event of run.events) events.push(event);
    })();
    const titles = () => events.filter(e => e.type === 'activity').map(e => e.title);
    try {
      await vi.waitFor(() => expect(events.filter(e => e.type === 'tool_result')).toHaveLength(2));
      expect(titles()).toEqual(['Checking date records']);
      await vi.advanceTimersByTimeAsync(13_000);
      expect(titles()).toEqual(['Checking date records']);

      await h.finishTool();
      await vi.waitFor(() => expect(events.some(e => e.type === 'tool_use' && e.name === '执行命令')).toBe(true));
      await vi.advanceTimersByTimeAsync(13_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(titles()).toEqual(['Checking date records']);
      expect(events.some(e => e.type === 'text' || e.type === 'final_text')).toBe(false);
      expect(JSON.stringify(events)).not.toContain('private');
    } finally {
      await run.stop();
      await drain;
      vi.useRealTimers();
    }
  });

  // Billed native inference, with isolated input files and a synthetic Lark sink.
  it.runIf(process.env.BRIDGE_TEST_NATIVE_AGENTS === '1')('shows actual findings and next checks during native AGY work without tool counters', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'bridge-acp-milestone-'));
    dirs.push(cwd);
    await writeFile(join(cwd, 'plan.txt'), 'Opening count: 36\n');
    await writeFile(join(cwd, 'ledger.txt'), 'Opening count: 34\n');
    await writeFile(join(cwd, 'correction.txt'), 'Confirmed final count: 35\n');
    await writeFile(join(cwd, 'verify.mjs'), "await new Promise(resolve => setTimeout(resolve, 16_000)); console.log('35');\n");
    const run = new AgyAdapter().run({ runId: 'native-milestone', cwd, model: 'gemini-4-neon',
      reasoningEffort: 'low', sandbox: 'danger-full-access', stopGraceMs: 0,
      prompt: 'Read plan.txt and ledger.txt separately to reconcile the opening counts. Let me know what differs '
        + 'before checking correction.txt. Then run node verify.mjs and wait for its result (about 16 seconds) '
        + 'to verify the corrected count before giving only the final number. Work only in this scratch directory and do not change anything.' });
    const replies: string[] = [];
    const order: string[] = [];
    const headings: string[] = [];
    const toolHeadings: string[] = [];
    const panelEvents = new Readable({ objectMode: true, read() {} });
    const panel = new CotPublisher({ runId: run.runId, chatId: 'oc_synthetic', originMessageId: 'om_synthetic',
      scope: 'oc_synthetic:omt_synthetic', inputPreview: 'Reconcile the sample counts', client: {
        async create() { return { cot_id: 'cot_test', message_id: 'om_test_panel' }; },
        async update(_ref, events) {
          for (const event of events) {
            if (event.event_type !== 'TEXT_MESSAGE_CONTENT') continue;
            const { messageId, delta } = JSON.parse(event.content);
            if (messageId.startsWith('activity-agent-')) {
              headings.push(delta.trim());
              order.push('heading');
            } else if (messageId.startsWith('activity-tool-')) {
              toolHeadings.push(delta.trim());
              order.push('tool-heading');
            }
          }
        },
        async complete() {},
        async announceContinuation() {},
      } });
    await panel.start();
    const render = consumeCotEvents(panelEvents, panel, { detail: 'brief', showTools: false });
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
        panelEvents.push(evt);
        if (evt.type === 'final_text') {
          // ACP does not label ordinary assistant text by phase. Keep AGY's
          // final response intact rather than treating its wording as a gate.
          expect(evt.content.trimEnd().split('\n').at(-1)).toBe('35');
          order.push('final');
        }
        if (evt.type === 'error') throw new Error(evt.message);
      }
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain('36');
      expect(replies[0]).toContain('34');
      expect(headings.length).toBeGreaterThanOrEqual(3);
      expect(headings.some(note => note.includes('36') && note.includes('34'))).toBe(true);
      expect(toolHeadings).toEqual([]);
      expect(order.indexOf('heading')).toBeLessThan(order.indexOf('final'));
      expect(order.indexOf('commentary')).toBeLessThan(order.indexOf('final'));
      expect(headings.every(heading => !replies.some(reply => heading.includes(reply)))).toBe(true);
    } finally {
      clearTimeout(deadline);
      panelEvents.push(null);
      await render;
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

  it.each(['tool still running', 'recent tool result', 'tool beyond display budget'] as const)(
    'does not close the original native request at 30 minutes with a %s',
    async (activity) => {
      const h = await fixture(activity === 'tool beyond display budget' ? 'past-display-budget' : 'follow-up');
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
      const run = h.agent.run({ runId: 'long-run', cwd: h.cwd, model: 'gemini-4-neon',
        prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 });
      const events: AgentEvent[] = [];
      const drain = (async () => { for await (const event of run.events) events.push(event); })();
      try {
        if (activity === 'tool beyond display budget') {
          await vi.waitFor(async () => expect((await h.calls()).some(c => c.method === 'fixture/held-tool-sent')).toBe(true));
          expect(events.filter(e => e.type === 'tool_use')).toHaveLength(128);
        } else {
          await vi.waitFor(() => expect(events.some(e => e.type === 'tool_use')).toBe(true));
        }
        await vi.advanceTimersByTimeAsync(29 * 60_000);
        if (activity === 'recent tool result') {
          await h.finishTool();
          await vi.waitFor(() => expect(events.some(e => e.type === 'tool_result')).toBe(true));
        }
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(events.some(e => e.type === 'error')).toBe(false);
        if (activity !== 'recent tool result') await h.finishTool();
        await h.finishPrompt();
        await drain;
        expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
        expect((await h.calls()).filter(c => c.method === 'session/prompt')).toHaveLength(1);
      } finally {
        await run.stop();
        await drain;
        vi.useRealTimers();
      }
    },
  );

  it('times out a silent native prompt even after unrelated session and usage notifications', async () => {
    const h = await fixture('idle-usage');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    const run = h.agent.run({ runId: 'idle-run', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const drain = collect(run);
    try {
      await vi.waitFor(async () => expect((await h.calls()).some(c => c.method === 'session/prompt')).toBe(true));
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      await h.finishTool();
      await vi.waitFor(async () => expect((await h.calls()).some(c => c.method === 'fixture/noise-sent')).toBe(true));
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      const events = await drain;
      expect(events.at(-1)).toMatchObject({ type: 'error', terminationReason: 'timeout', code: 'agy_idle_timeout' });
      expect(events.some(e => e.type === 'final_text')).toBe(false);
      expect((await h.calls()).filter(c => c.method === 'session/prompt')).toHaveLength(1);
    } finally {
      await run.stop();
      await drain;
      vi.useRealTimers();
    }
  });

  it('still times out an unanswered ACP control request', async () => {
    const h = await fixture('silent-initialize');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    const run = h.agent.run({ runId: 'control-timeout', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 });
    const drain = collect(run);
    try {
      await vi.waitFor(async () => expect((await h.calls()).some(c => c.method === 'initialize')).toBe(true));
      await vi.advanceTimersByTimeAsync(12_000);
      expect((await drain).at(-1)).toMatchObject({ type: 'error', terminationReason: 'timeout', code: 'agy_rpc_timeout' });
      expect((await h.calls()).some(c => c.method === 'session/prompt')).toBe(false);
    } finally {
      await run.stop();
      await drain;
      vi.useRealTimers();
    }
  });

  it.each(['complete', 'continue', 'stop'] as const)(
    'can %s native work even after the old four-hour cap',
    async (ending) => {
      const h = await fixture('follow-up');
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
      const run = h.agent.run({ runId: 'long-active-tool', cwd: h.cwd, model: 'gemini-4-neon',
        prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 });
      const events: AgentEvent[] = [];
      const drain = (async () => { for await (const event of run.events) events.push(event); })();
      try {
        await vi.waitFor(() => expect(events.some(e => e.type === 'tool_use')).toBe(true));
        // Also exceeds Node's maximum setTimeout delay: there must be no synthetic deadline.
        await vi.advanceTimersByTimeAsync(31 * 24 * 60 * 60_000);
        expect(events.some(e => e.type === 'error' || e.type === 'done')).toBe(false);
        if (ending === 'continue') {
          const admission = run.steer!('follow-up marker');
          await h.finishTool();
          await expect(admission).resolves.toBe(true);
        } else if (ending === 'complete') {
          await h.finishTool();
          await h.finishPrompt();
        } else {
          await run.stop();
        }
        await drain;
        expect(events.at(-1)).toMatchObject(ending === 'stop'
          ? { type: 'error', terminationReason: 'interrupted' }
          : { type: 'done', sessionId: 'agy-new', terminationReason: 'normal' });
        const prompts = (await h.calls()).filter(c => c.method === 'session/prompt');
        expect(prompts).toHaveLength(ending === 'continue' ? 2 : 1);
        if (ending === 'continue') {
          expect(prompts[1]?.params).toMatchObject({ sessionId: 'agy-new', prompt: expect.arrayContaining([
            { type: 'text', text: 'follow-up marker' },
          ]) });
          expect(events).toContainEqual({ type: 'final_text', content: 'updated answer' });
        }
      } finally {
        await run.stop();
        await drain;
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ['max_turn_requests', 'agy_max_turn_requests', 'failed'],
    ['max_tokens', 'agy_max_tokens', 'failed'],
    ['refusal', 'agy_refusal', 'failed'],
    ['cancelled', 'agy_native_cancelled', 'interrupted'],
    ['end_turn', 'agy_empty_reply', 'failed'],
    ['rpc_error', 'agy_native_rpc_error', 'failed'],
  ] as const)('classifies ACP termination %s without retrying or exposing diagnostics', async (reason, code, terminationReason) => {
    const h = await fixture('stop:' + reason);
    const events = await collect(h.agent.run({ runId: 'run', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'original request', sandbox: 'danger-full-access', stopGraceMs: 0 }));
    expect(events.at(-1)).toMatchObject({ type: 'error', code, terminationReason });
    expect(events.some(e => e.type === 'final_text')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('private diagnostic');
    expect((await h.calls()).filter(c => c.method === 'session/prompt')).toHaveLength(1);
  });

  it.each([
    ['upstream-404', 404],
    ['upstream-503-close-error', 503],
  ] as const)('does not report a terminal %s warning as an end_turn success', async (fault, status) => {
    const h = await fixture(fault);
    const events = await collect(h.agent.run({ runId: 'upstream-failure', cwd: h.cwd, model: 'gemini-4-carbon',
      prompt: 'original request', sessionId: 'agy-previous', sandbox: 'danger-full-access' }));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'agy_upstream_http_error', terminationReason: 'failed',
      message: expect.stringContaining(`HTTP ${status}`) });
    expect(events.some(event => event.type === 'final_text' || event.type === 'done')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('private diagnostic');
    const calls = await h.calls();
    expect(calls.filter(c => c.method === 'session/prompt')).toHaveLength(1);
    expect(calls.filter(c => c.method === 'session/close')).toEqual([
      { method: 'session/close', params: { sessionId: 'agy-previous' } },
    ]);
  });

  it.each(['quoted-upstream-warning', 'recovered-upstream-warning', 'quoted-executor-warning'])(
    'retains a successful reply with a %s', async (fault) => {
      const h = await fixture(fault);
      const events = await collect(h.agent.run({ runId: 'quoted-warning', cwd: h.cwd, model: 'gemini-4-carbon',
        prompt: 'inspect logs', sandbox: 'danger-full-access' }));
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      expect(events).toContainEqual({
        type: 'final_text',
        content: expect.stringContaining(fault === 'quoted-executor-warning' ? 'MODEL_PLACEHOLDER_M535' : 'NOT_FOUND (code 404)'),
      });
    },
  );

  it('recovers a transient MODEL_PLACEHOLDER lookup miss on a fresh ACP process with the same session and model', async () => {
    const h = await fixture('transient-model-placeholder');
    const events = await collect(h.agent.run({
      runId: 'recover-model-key', cwd: h.cwd, model: 'gemini-4-neon', reasoningEffort: 'xhigh',
      prompt: 'publish the six remaining upgrade posts', sessionId: 'agy-previous', sandbox: 'danger-full-access',
    }));
    expect(events.at(-1)).toMatchObject({ type: 'done', sessionId: 'agy-previous', terminationReason: 'normal' });
    expect(events.filter(e => e.type === 'final_text')).toEqual([
      { type: 'final_text', content: 'Completed remaining six posts cleanly.' },
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'activity', title: '恢复中断的 AGY 会话', source: 'agent',
    }));
    expect(JSON.stringify(events)).not.toContain('MODEL_PLACEHOLDER_M535');
    const calls = await h.calls();
    const resumes = calls.filter(c => c.method === 'session/resume');
    expect(resumes).toHaveLength(2);
    expect(resumes.map(c => (c.params as { sessionId?: string })?.sessionId)).toEqual(['agy-previous', 'agy-previous']);
    const prompts = calls.filter(c => c.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]?.params)).not.toContain('publish the six remaining upgrade posts');
    expect(JSON.stringify(prompts[1]?.params)).toContain('模型映射瞬时刷新异常中断');
  });

  it('fails closed without completion markers when MODEL_PLACEHOLDER recovery exhausts or a non-placeholder executor error occurs', async () => {
    for (const [fault, expectedCode] of [
      ['persistent-model-placeholder', 'agy_model_key_error'],
      ['executor-error', 'agy_executor_error'],
    ] as const) {
      const h = await fixture(fault);
      const events = await collect(h.agent.run({
        runId: fault, cwd: h.cwd, model: 'gemini-4-neon', reasoningEffort: 'xhigh',
        prompt: 'original request', sessionId: 'agy-previous', sandbox: 'danger-full-access',
      }));
      expect(events.at(-1)).toMatchObject({ type: 'error', code: expectedCode, terminationReason: 'failed' });
      expect(events.some(event => event.type === 'final_text' || event.type === 'done')).toBe(false);
      expect(JSON.stringify(events)).not.toContain('MODEL_PLACEHOLDER_M535');
      expect(JSON.stringify(events)).not.toContain('private diagnostic');
      const prompts = (await h.calls()).filter(c => c.method === 'session/prompt');
      expect(prompts).toHaveLength(fault === 'persistent-model-placeholder' ? 3 : 1);
    }
  });

  it('keeps a native subagent turn alive past 30 minutes while subagent steps or ACP server generation progress, then times out after 30 minutes of silence', async () => {
    const h = await fixture('subagent-liveness');
    const staleLog = join(h.appDataDir, 'brain', 'subagent-stale-old', '.system_generated', 'logs', 'transcript.jsonl');
    await mkdir(join(h.appDataDir, 'brain', 'subagent-stale-old', '.system_generated', 'logs'), { recursive: true });
    await writeFile(staleLog, '{"step":0}\n');
    await mkdir(join(h.appDataDir, 'log'), { recursive: true });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    const subagentSteps = join(h.appDataDir, 'brain', 'subagent-active-1', '.system_generated', 'steps', '1');
    const run = h.agent.run({
      runId: 'subagent-long-run', cwd: h.cwd, model: 'gemini-4-neon',
      prompt: 'inspect connections via subagent', sandbox: 'danger-full-access', stopGraceMs: 0,
    });
    const events: AgentEvent[] = [];
    const drain = (async () => { for await (const event of run.events) events.push(event); })();
    try {
      await vi.waitFor(() => expect(events.some(e => e.type === 'tool_result')).toBe(true));
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      await mkdir(subagentSteps, { recursive: true });
      await writeFile(join(subagentSteps, 'output.txt'), 'captured screenshot 1\n');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      while (vi.getTimerCount() === 0) await new Promise(resolve => setImmediate(resolve));
      expect(events.some(e => e.type === 'error' || e.type === 'done')).toBe(false);

      // Next 31 minutes: no new step file, but the ACP Go server logs subagent streamGenerateContent.
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      const pidCall = (await h.calls()).find(c => typeof (c as { pid?: unknown }).pid === 'number') as { pid?: number } | undefined;
      expect(pidCall?.pid).toEqual(expect.any(Number));
      const acpLog = join(h.appDataDir, 'log', `acp-server-20261206_000000-${pidCall!.pid}.log`);
      await writeFile(acpLog, 'boot\nv1internal:streamGenerateContent?alt=sse\n');
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      while (vi.getTimerCount() === 0) await new Promise(resolve => setImmediate(resolve));
      expect(events.some(e => e.type === 'error' || e.type === 'done')).toBe(false);

      // Now let everything go silent for another 31 minutes: watchdog must stop it despite staleLog existing.
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      await drain;
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'agy_idle_timeout', terminationReason: 'timeout' });
    } finally {
      await run.stop();
      await drain;
      vi.useRealTimers();
    }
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
      await vi.waitFor(() => expect(events).toHaveLength(5), { timeout: 2_000 });
      const toolEvents = events.filter(event => event.type === 'tool_use' || event.type === 'tool_result');
      const [read, , other] = toolEvents;
      expect(events.filter(event => event.type === 'progress')).toEqual([
        { type: 'progress', delta: 'AGY 会话已就绪，开始处理请求。' },
      ]);
      expect(events.filter(event => event.type === 'activity')).toEqual([]);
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
      expect(events.slice(5)).toEqual(ending === 'complete' ? [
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
  const appDataDir = join(cwd, 'app-data');
  const counterFile = join(cwd, 'spawn-count');
  const finish = join(cwd, 'finish-prompt');
  const toolDone = join(cwd, 'finish-tool');
  await writeFile(log, '');
  await writeFile(binary, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const fault = ${JSON.stringify(fault)};
const log = ${JSON.stringify(log)};
const appDataDir = ${JSON.stringify(appDataDir)};
const counterFile = ${JSON.stringify(counterFile)};
const spawnIndex = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1;
writeFileSync(counterFile, String(spawnIndex));
const capture = v => appendFileSync(log, JSON.stringify(v) + '\\n');
capture({ argv: process.argv.slice(2), pid: process.pid });
if (fault === 'subagent-liveness' && existsSync(appDataDir + '/log')) {
  writeFileSync(appDataDir + '/log/acp-server-20261206_000000-' + process.pid + '.log', 'boot\\n');
}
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
  if (method === 'initialize' && fault === 'silent-initialize') return;
  if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {
    sessionCapabilities: { resume: {}, close: {} }, promptCapabilities: {
      image: fault !== 'no-image-capability', embeddedContext: fault !== 'no-link-capability',
    },
  } };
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
  if (method === 'session/close' && fault === 'upstream-503-close-error') {
    return emit({ id, error: { code: -32603, message: 'private close error' } });
  }
  if (method === 'session/prompt') {
    const update = (sessionId, update) => emit({ method: 'session/update', params: { sessionId, update } });
    const text = (sessionId, sessionUpdate, text) => update(sessionId, { sessionUpdate, content: { type: 'text', text } });
    if (fault?.startsWith('stop:')) {
      const stopReason = fault.slice(5);
      if (stopReason === 'rpc_error') return emit({ id, error: { code: -32603, message: 'private diagnostic' } });
      return emit({ id, result: { stopReason } });
    }
    const notFound = '⚠ NOT_FOUND (code 404): private diagnostic';
    if (fault === 'upstream-404' || fault === 'upstream-503-close-error') {
      // AGY 1.5 can append its own warning to partial assistant output,
      // then signal end_turn. Split the warning across chunks as well.
      text(params.sessionId, 'agent_message_chunk', 'Work in progress.\\n\\n⚠ ');
      text(params.sessionId, 'agent_message_chunk', fault === 'upstream-404'
        ? notFound.slice(2) : 'UNAVAILABLE (code 503): private diagnostic');
      return emit({ id, result: { stopReason: 'end_turn' } });
    }
    if (fault === 'quoted-upstream-warning' || fault === 'recovered-upstream-warning') {
      text(params.sessionId, 'agent_message_chunk', fault === 'quoted-upstream-warning' ? '> ' + notFound : notFound);
      if (fault === 'recovered-upstream-warning') text(params.sessionId, 'agent_message_chunk', '\\n\\nThe request recovered.');
      return emit({ id, result: { stopReason: 'end_turn' } });
    }
    if (fault === 'quoted-executor-warning') {
      text(params.sessionId, 'agent_message_chunk', '> ⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found');
      return emit({ id, result: { stopReason: 'end_turn' } });
    }
    if (fault === 'transient-model-placeholder' || fault === 'persistent-model-placeholder') {
      if (fault === 'transient-model-placeholder' && spawnIndex >= 2) {
        text(params.sessionId, 'agent_message_chunk', 'Completed remaining six posts cleanly.');
        return emit({ id, result: { stopReason: 'end_turn' } });
      }
      text(params.sessionId, 'agent_message_chunk', 'Publishing remaining posts...\\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found');
      return emit({ id, result: { stopReason: 'end_turn' } });
    }
    if (fault === 'executor-error') {
      text(params.sessionId, 'agent_message_chunk', 'Partial progress\\n⚠️ agent executor error: private diagnostic crash');
      return emit({ id, result: { stopReason: 'end_turn' } });
    }
    if (fault === 'subagent-liveness') {
      const subUri = 'file://' + appDataDir + '/brain/subagent-active-1/.system_generated/logs/transcript.jsonl';
      const staleUri = 'file://' + appDataDir + '/brain/subagent-stale-old/.system_generated/logs/transcript.jsonl';
      update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'invoke-sub-1', status: 'in_progress' });
      update(params.sessionId, {
        sessionUpdate: 'tool_call_update', toolCallId: 'invoke-sub-1', status: 'completed',
        rawOutput: 'Referenced ' + staleUri + '\\nCreated the following subagent:\\n{"conversationId": "subagent-active-1", "logAbsoluteUri": "' + subUri + '"}',
      });
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(finish)})) return;
        clearInterval(timer);
        heldPrompt = undefined;
        text(params.sessionId, 'agent_message_chunk', 'Subagent outreach completed.');
        emit({ id, result: { stopReason: 'end_turn' } });
      }, 10);
      heldPrompt = { id, timer, sessionId: params.sessionId };
      return;
    }
    if (fault === 'idle-usage') {
      let sent = false;
      const timer = setInterval(() => {
        if (sent || !existsSync(${JSON.stringify(toolDone)})) return;
        sent = true;
        update(params.sessionId, { sessionUpdate: 'usage_update', used: 10 });
        text('another-session', 'agent_message_chunk', 'private other conversation');
        capture({ method: 'fixture/noise-sent' });
      }, 10);
      heldPrompt = { id, timer, sessionId: params.sessionId };
      return;
    }
    if (fault === 'follow-up' || fault === 'follow-up-race' || fault === 'past-display-budget') {
      if (params.prompt.some(part => part.text === 'follow-up marker')) {
        text(params.sessionId, 'agent_message_chunk', 'updated answer');
        return emit({ id, result: { stopReason: 'end_turn' } });
      }
      text(params.sessionId, 'agent_message_chunk', 'old partial answer');
      if (fault === 'past-display-budget') {
        for (let n = 0; n < 128; n++) {
          const toolCallId = 'completed-' + n;
          update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId, status: 'completed' });
        }
      }
      update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'held-tool', status: 'in_progress' });
      capture({ method: 'fixture/held-tool-sent' });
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
    if (fault === 'wrapped-progress') {
      const wrapped = (toolCallId, ToolName, Arguments) => {
        const input = { ServerName: 'lark-bridge-progress', ToolName, Arguments };
        return { toolCallId, name: 'call_mcp_tool', kind: 'execute', title: 'private native title',
          args: input, rawInput: input };
      };
      const pair = (call, completion = call, status = 'completed') => {
        update(params.sessionId, { ...call, sessionUpdate: 'tool_call', status: 'in_progress' });
        update(params.sessionId, { ...completion, sessionUpdate: 'tool_call_update', status });
      };
      pair(wrapped('panel', 'report_activity', { title: 'Checking dates', detail: 'Comparing both periods.' }));
      pair(wrapped('milestone', 'report_progress', { message: 'Dates confirmed.' }));
      const note = wrapped('rejected', 'report_activity', { title: 'private note' });
      pair(note, note, 'failed');
      const foreign = { ...note, toolCallId: 'foreign', rawInput: { ...note.rawInput, ServerName: 'other-server' } };
      pair(foreign);
      pair({ ...note, toolCallId: 'other-method', name: 'ordinary_tool' });
      pair(wrapped('other-target', 'other_tool', { title: 'private note' }));
      pair({ ...note, toolCallId: 'changed' }, { ...foreign, toolCallId: 'changed' });
      pair({ ...note, toolCallId: 'changed-tool' }, wrapped('changed-tool', 'report_progress', { message: 'private' }));
      pair({ ...note, toolCallId: 'changed-sparse' }, { toolCallId: 'changed-sparse', rawInput: foreign.rawInput });
      pair({ ...note, toolCallId: 'bad-data', rawInput: { ...note.rawInput, Arguments: 'private' } });
      pair(wrapped('sparse', 'report_activity', { title: 'Records checked' }), { toolCallId: 'sparse' });
      pair(wrapped('duplicate', 'report_progress', { message: ' Dates confirmed. ' }), { toolCallId: 'duplicate' });
    }
    if (fault === 'rolling-activity') {
      const send = (u) => update(params.sessionId, u);
      const publicNote = { name: 'mcp_lark-bridge-progress_report_activity', toolCallId: 'activity',
        rawInput: { title: 'Checking date records' } };
      send({ ...publicNote, sessionUpdate: 'tool_call', status: 'in_progress' });
      send({ ...publicNote, sessionUpdate: 'tool_call_update', status: 'completed' });
      for (const toolCallId of ['read-1', 'read-2']) {
        send({ toolCallId, sessionUpdate: 'tool_call', status: 'in_progress', kind: 'read',
          rawInput: { path: 'private filename' } });
        send({ toolCallId, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'private result' });
      }
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(toolDone)})) return;
        clearInterval(timer);
        send({ toolCallId: 'run-command', sessionUpdate: 'tool_call', kind: 'execute', status: 'in_progress',
          rawInput: { command: 'private command' }, title: 'private tool title' });
      }, 10);
      return;
    }
    if (fault === 'progress' || fault === 'commentary') {
      const activity = (sessionId, toolCallId, title, detail, status = 'completed') => {
        const event = { toolCallId, name: 'mcp_lark-bridge-progress_report_activity', kind: 'other',
          title: 'private native title', rawInput: { title, detail, toolSummary: 'private summary' } };
        update(sessionId, { ...event, status: 'in_progress', sessionUpdate: 'tool_call' });
        update(sessionId, { ...event, status, sessionUpdate: 'tool_call_update' });
      };
      if (fault === 'commentary') {
        activity('other-session', 'wrong-activity-scope', 'another group');
        activity(params.sessionId, 'failed-activity', 'private failed activity', undefined, 'failed');
        activity(params.sessionId, 'oversized-activity', 'private '.repeat(24));
        activity(params.sessionId, 'invalid-detail', 'private title', 'private first line\\nprivate second line');
        activity(params.sessionId, 'early-activity', 'Checking date records', 'Compare the reporting periods before reconciling totals.');
        activity(params.sessionId, 'duplicate-activity', ' Checking date records ', ' Compare the reporting periods before reconciling totals. ');
      }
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
        activity(params.sessionId, 'second-activity', 'Checking date records', 'The periods disagree, so check which version was replaced.');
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
    cwd, appDataDir, binary,
    agent: new AgyAdapter({ binary, mediaDir: cwd, appDataDir, recoveryDelaysMs: [10, 20] }),
    finishPrompt: () => writeFile(finish, ''),
    finishTool: () => writeFile(toolDone, ''),
    calls: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { method?: string; params?: unknown }),
  };
}
