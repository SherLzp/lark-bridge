import type { NormalizedMessage } from '@larksuite/channel';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { FakeAgentEvents } from '../../helpers/fake-agent.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { log } from '../../../src/core/logger.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
}

interface FakeLarkChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ chatId: string; content: unknown; options?: unknown }>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: {
      v6: {
        application: {
          get: ReturnType<typeof vi.fn>;
        };
      };
    };
    im: {
      v1: {
        message: {
          get: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  fetchRawMessage: ReturnType<typeof vi.fn>;
  downloadResourceToFile: ReturnType<typeof vi.fn>;
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

type StreamFn = FakeLarkChannel['stream'];
type SendFn = FakeLarkChannel['send'];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('markdown stream startup failures', () => {
  it('steers a text follow-up into the active Codex run instead of queueing another run', async () => {
    const steered: string[] = [];
    const h = await createHarness({
      events: [{ type: 'system', threadId: 'thread-1' }],
      followUpMode: 'interrupt',
      holdOpen: true,
      steer: async (prompt) => {
        steered.push(prompt);
        return true;
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_follow_up', 'new direction'));
    await waitFor(() => steered.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(h.agent.runOptions).toHaveLength(1);
    expect(steered[0]).toContain('new direction');
    expect(h.agent.runs[0]?.stopped).toBe(false);
    expect(h.channel.rawClient.im.v1.messageReaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ path: { message_id: 'om_follow_up' } }),
    );
    await waitFor(() =>
      h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.some(
        ([request]) => request.path.message_id === 'om_follow_up',
      ),
    );
  });

  it('steers reply quotes with their context without stopping the active run', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await h.channel.handlers.message?.({ ...message('om_reply', 'adjust this'), replyToMessageId: 'om_quote' });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]?.[0]).toContain('quoted requirements');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_quote', { cardContentType: 'user_card_content' });
    expect(h.agent.runs[0]?.stopped).toBe(false);
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it('steers an image plus text with validated media', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await h.channel.handlers.message?.({ ...message('om_media', 'inspect this'),
      resources: [{ type: 'image', fileKey: 'resource-1' }] });
    expect(steer).toHaveBeenCalledTimes(1);
    const [prompt, images] = steer.mock.calls[0]!;
    const payload = JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(payload.attachments[0]).toMatchObject({ decision: 'accepted', kind: 'image', sourceMessageId: 'om_media' });
    expect(await readFile(payload.attachments[0].path, 'utf8')).toBe('fixture resource-1');
    expect(images).toEqual([payload.attachments[0].path]);
    expect(h.agent.runs[0]?.stopped).toBe(false);
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it('starts an IM run with storage references instead of predownloading files, audio or video', async () => {
    const h = await createHarness();
    h.channel.downloadResourceToFile.mockRejectedValue(new Error('media transfer is unavailable'));
    await startTestBridge(h);

    await h.channel.handlers.message?.({ ...message('om_media', 'inspect what is needed'),
      resources: [
        { type: 'file', fileKey: 'file_v3_document', fileName: 'a.pdf' },
        { type: 'audio', fileKey: 'file_v3_audio' },
        { type: 'video', fileKey: 'file_v3_video', fileName: 'video.mp4' },
      ] });
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.downloadResourceToFile).not.toHaveBeenCalled();
    const prompt = h.agent.runOptions[0]!.prompt;
    const payload = JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(payload.attachments).toEqual([
      { kind: 'file', decision: 'deferred', requiredness: 'optional', storage: 'lark-message',
        sourceMessageId: 'om_media', sourceFileKey: 'file_v3_document', originalName: 'a.pdf' },
      { kind: 'audio', decision: 'deferred', requiredness: 'optional', storage: 'lark-message',
        sourceMessageId: 'om_media', sourceFileKey: 'file_v3_audio' },
      { kind: 'video', decision: 'deferred', requiredness: 'optional', storage: 'lark-message',
        sourceMessageId: 'om_media', sourceFileKey: 'file_v3_video', originalName: 'video.mp4' },
    ]);
    expect(prompt).toContain('lark-cli im +messages-resources-download');
  });

  it('steers the original storage reference for a held attachment without starting a transfer', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    h.channel.downloadResourceToFile.mockRejectedValue(new Error('media transfer is unavailable'));
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.({ ...message('om_file', ''), resources: [
      { type: 'file', fileKey: 'file_v3_held', fileName: 'original.mp4' },
    ] });
    expect(steer).not.toHaveBeenCalled();
    await h.channel.handlers.message?.(message('om_instruction', 'use the file'));

    expect(h.channel.downloadResourceToFile).not.toHaveBeenCalled();
    expect(steer).toHaveBeenCalledTimes(1);
    const [prompt, images] = steer.mock.calls[0]!;
    const payload = JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(payload.attachments).toEqual([expect.objectContaining({
      decision: 'deferred', sourceMessageId: 'om_file', sourceFileKey: 'file_v3_held',
    })]);
    expect(images).toEqual([]);
    expect(h.agent.runs[0]?.stopped).toBe(false);
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it('keeps the combined image and reference count bounded and omits invalid resource keys', async () => {
    const h = await createHarness();
    h.profileConfig.attachments.maxCount = 2;
    await startTestBridge(h);
    await h.channel.handlers.message?.({ ...message('om_media', 'use the attachments'), resources: [
      { type: 'image', fileKey: 'resource-1' },
      { type: 'file', fileKey: 'not-a-lark-file-key' },
      { type: 'file', fileKey: ['file_v3_array'] as unknown as string },
      { type: 'file', fileKey: 'file_v3_first' },
      { type: 'file', fileKey: 'file_v3_omitted' },
    ] });
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.downloadResourceToFile).toHaveBeenCalledTimes(1);
    const { prompt, images } = h.agent.runOptions[0]!;
    expect(images).toHaveLength(1);
    const payload = JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!);
    expect(payload.attachments).toEqual([
      expect.objectContaining({ kind: 'image', decision: 'accepted' }),
      expect.objectContaining({ kind: 'file', decision: 'deferred', sourceFileKey: 'file_v3_first' }),
    ]);
    expect(prompt).toContain('有 3 个飞书附件引用未传入');
    expect(prompt).not.toContain('not-a-lark-file-key');
    expect(prompt).not.toContain('file_v3_array');
    expect(prompt).not.toContain('file_v3_omitted');
  });

  it('includes held attachments in the next steered instruction', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await h.channel.handlers.message?.({ ...message('om_image', ''), resources: [{ type: 'image', fileKey: 'held' }] });
    expect(steer).not.toHaveBeenCalled();
    await h.channel.handlers.message?.(message('om_instruction', 'use the image'));
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]?.[0]).toContain('om_image');
    expect(steer.mock.calls[0]?.[1]).toHaveLength(1);
  });

  it('does not send rejected images as native image input', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    h.profileConfig.attachments.imageMaxBytes = 1;
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    await h.channel.handlers.message?.({ ...message('om_image', 'inspect'), resources: [{ type: 'image', fileKey: 'too-large' }] });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]?.[0]).toContain('image-too-large');
    expect(steer.mock.calls[0]?.[1]).toEqual([]);
    expect(h.agent.runs[0]?.stopped).toBe(false);
  });

  it('keeps follow-up order while quote resolution is pending', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    const quote = deferred<unknown[]>();
    h.channel.fetchRawMessage.mockImplementation(() => quote.promise);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    const slow = h.channel.handlers.message?.({ ...message('om_slow', 'first change'), replyToMessageId: 'om_quote' });
    await waitFor(() => h.channel.fetchRawMessage.mock.calls.length === 1);
    const fast = h.channel.handlers.message?.(message('om_fast', 'second change'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(steer).not.toHaveBeenCalled();
    quote.resolve([]);
    await Promise.all([slow, fast]);
    expect(steer.mock.calls.map(([prompt]) => JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/s)![1]!).text))
      .toEqual(['first change', 'second change']);
  });

  it('lets /stop cancel a follow-up while quote resolution is pending', async () => {
    const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => true);
    const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
      events: [{ type: 'system', threadId: 'thread-1' }], steer });
    const quote = deferred<unknown[]>();
    h.channel.fetchRawMessage.mockImplementation(() => quote.promise);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);
    const slow = h.channel.handlers.message?.({ ...message('om_slow', 'change'), replyToMessageId: 'om_quote' });
    await waitFor(() => h.channel.fetchRawMessage.mock.calls.length === 1);
    await h.channel.handlers.message?.(message('om_stop', '/stop'));
    quote.resolve([]);
    await slow;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(steer).not.toHaveBeenCalled();
    expect(h.agent.runs[0]?.stopped).toBe(true);
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it.each(['rejected', 'throws', 'finished-during-prepare'] as const)(
    'queues the rich follow-up on the saved thread when steer is %s', async (failure) => {
      const steer = vi.fn(async (_prompt: string, _images?: readonly string[]) => {
        if (failure === 'throws') throw new Error('steer unavailable');
        return false;
      });
      const h = await createHarness({ holdOpen: true, followUpMode: 'queue',
        events: [[{ type: 'system', threadId: 'thread-1' }], [{ type: 'done', terminationReason: 'normal' }]], steer });
      const catalog = new SessionCatalog(join(h.tmp.profile, 'catalog.json'));
      cleanups.push(() => catalog.flush());
      await startTestBridge({ ...h, sessionCatalog: catalog });
      await h.channel.handlers.message?.(message('om_first', 'first'));
      await waitFor(() => h.agent.runOptions.length === 1);
      if (failure === 'finished-during-prepare') {
        h.channel.fetchRawMessage.mockImplementation(async () => {
          h.agent.runs[0]!.complete();
          await new Promise((resolve) => setTimeout(resolve, 30));
          return [];
        });
      }
      await h.channel.handlers.message?.({ ...message('om_reply', 'continue with this'), replyToMessageId: 'om_quote' });
      if (failure !== 'finished-during-prepare') {
        expect(steer).toHaveBeenCalledTimes(1);
        expect(h.agent.runs[0]?.stopped).toBe(false);
        expect(h.agent.runOptions).toHaveLength(1);
        h.agent.runs[0]!.complete();
      }
      await waitFor(() => h.agent.runOptions.length === 2);
      expect(h.agent.runOptions[1]?.threadId).toBe('thread-1');
      expect(h.agent.runOptions[1]?.prompt).toContain('continue with this');
    },
  );

  it('does not leave the IM queue blocked when the agent exits before stream producer starts', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.channel.rawClient.im.v1.messageReaction.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_first', reaction_id: 'reaction_1' },
      }),
    );
    expect(lastMarkdown(h.channel)).toContain('agent 失败');
    expect(lastMarkdown(h.channel)).toContain('codex exited with code 1');
  });

  it('does not wait for the working reaction before draining a failed agent run', async () => {
    const reaction = deferred<{ data: { reaction_id: string } }>();
    const h = await createHarness({
      reactionCreate: () => reaction.promise,
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2, 1000);

    expect(lastMarkdown(h.channel)).toContain('agent 失败');

    reaction.resolve({ data: { reaction_id: 'reaction_1' } });
    await waitFor(() => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0);
  });

  it('keeps the Typing reaction enabled while detailed COT is active', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const body = url.includes('tenant_access_token')
          ? { code: 0, tenant_access_token: 'test-token', expire: 7200 }
          : init?.method === 'POST' && url.includes('/message_cot?')
            ? { code: 0, data: { cot_id: 'cot-1', message_id: 'om-cot-1' } }
            : { code: 0, data: {} };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const h = await createHarness({
      cotMessages: 'detailed',
      events: [
        { type: 'final_text', content: 'done' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_cot_typing', 'run'));
    await waitFor(
      () => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0,
    );

    expect(h.channel.rawClient.im.v1.messageReaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ path: { message_id: 'om_cot_typing' } }),
    );
  });

  it('logs stream failures that arrive after terminal grace expires', async () => {
    const streamFailure = deferred<void>();
    let streamProducerStarted = false;
    const h = await createHarness({
      // The first run has to stream something, or no progress stream is opened
      // at all and there is no late failure to log.
      events: [
        [
          { type: 'text', delta: 'progress update' },
          {
            type: 'error',
            message: 'codex exited with code 1: Error loading config.toml',
            terminationReason: 'failed',
          },
        ],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        if (producer) {
          streamProducerStarted = true;
          void producer({ setContent: vi.fn(async () => {}) });
        }
        await streamFailure.promise;
      },
    });
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => streamProducerStarted);
    await waitFor(
      () => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0,
      4500,
    );

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    streamFailure.reject(new Error('late stream failed'));

    await waitFor(() =>
      fail.mock.calls.some((call) =>
        call[0] === 'stream' &&
        call[1] instanceof Error &&
        call[1].message === 'late stream failed' &&
        (call[2] as { step?: string } | undefined)?.step === 'stream-terminal-late',
      ),
    );
  }, 10_000);

  it.each(['card','markdown','text'] as const)('reports an audited %s final instead of sending Over or rewriting it', async (messageReply) => {
    const original='Send to ops+contact@example.org, @Alice.';
    const h=await createHarness({ messageReply, events:[
      {type:'final_text',content:original},{type:'done',terminationReason:'normal'},
    ], send:async (_chat, content) => {
      if (JSON.stringify(content).includes(original)) {
        throw Object.assign(new Error('request failed'), {cause:{response:{data:{code:230028,msg:'audit rejected'}}}});
      }
      return {messageId:'om_safe_notice'};
    } });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_audit','run'));
    await waitFor(() => h.channel.sent.length >= 2);
    expect(h.channel.sent).toHaveLength(2);
    expect(JSON.stringify(h.channel.sent[0]?.content)).toContain(original);
    expect(h.channel.sent[1]?.options).toMatchObject({replyTo:'om_audit'});
    expect(markdownAt(h.channel,1)).toMatch(/飞书.*审核.*回复/);
    expect(markdownAt(h.channel,1)).not.toMatch(/example|Over/);
  });

  it('does not replay an audited progress stream or suppress a separately deliverable final', async () => {
    const h = await createHarness({
      events: [
        { type: 'text', delta: 'Previously unconfirmed ops@example.org' },
        { type: 'final_text', content: 'The checks have finished.' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async () => { throw Object.assign(new Error('content audit'), { code: 230028 }); },
    });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_progress_audit', 'run'));
    await waitFor(() => h.channel.sent.length === 3);
    expect(markdownAt(h.channel, 0)).toContain('进度');
    expect(markdownAt(h.channel, 1)).toBe('The checks have finished.');
    expect(markdownAt(h.channel, 2)).toBe('🏁 Over');
    expect(JSON.stringify(h.channel.sent)).not.toContain('ops@example.org');
  });

  it('sends the final reply followed by a distinct Over marker', async () => {
    const visibleProgress: string[] = [];
    const h = await createHarness({
      events: [
        { type: 'text', delta: 'progress update' },
        { type: 'final_text', content: 'FINAL_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_final', 'run'));
    await waitFor(() => h.channel.sent.length === 2);

    expect(visibleProgress.some((markdown) => markdown.includes('progress update'))).toBe(true);
    expect(h.channel.sent).toHaveLength(2);
    expect(markdownAt(h.channel, 0)).toContain('FINAL_SENTINEL');
    expect(markdownAt(h.channel, 1)).toBe('🏁 Over');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_final' });
    expect(h.channel.sent[1]?.options).toMatchObject({ replyTo: 'om_final' });
  });

  it('opens no progress stream for a final-only round', async () => {
    // The regression this guards: Codex answering without any commentary. The
    // SDK sends its streaming card as soon as `stream()` is called and finishes
    // an empty one with "(no content)", so the user saw that placeholder for a
    // few seconds, watched it get recalled, and only then got the answer.
    const streamCalls: unknown[] = [];
    const h = await createHarness({
      events: [
        { type: 'final_text', content: 'FINAL_ONLY_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        streamCalls.push(input);
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_final_only', 'run'));
    await waitFor(() => h.channel.sent.length === 2);
    // give a stray stream / recall a chance to fire before asserting
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(streamCalls).toHaveLength(0);
    expect(h.channel.sent).toHaveLength(2);
    expect(markdownAt(h.channel, 0)).toContain('FINAL_ONLY_SENTINEL');
    expect(markdownAt(h.channel, 1)).toBe('🏁 Over');
  });

  it('does not repeat streamed text as the final reply when Codex held nothing back', async () => {
    // Codex only reserves its *last* message as `final_text`; an abnormal turn
    // end (turn.failed, or the process dying before turn.completed) flushes it
    // as a text block instead. Those blocks are already on screen, so the
    // dedicated final reply must not post the same words a second time.
    const visibleProgress: string[] = [];
    const h = await createHarness({
      events: [
        { type: 'text', delta: '这是答案' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_final', 'run'));
    await waitFor(() => visibleProgress.some((markdown) => markdown.includes('这是答案')));
    // give a (duplicate) final reply a chance to fire before asserting
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });

  it('waits for a slow-opening progress stream instead of replying alongside it', async () => {
    // Opening a streaming card costs two API round trips. When the run finishes
    // first, replying right away duplicates the answer verbatim — once as text,
    // once as the card that lands a moment later.
    const visibleProgress: string[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'ANSWER_ONCE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await new Promise((resolve) => setTimeout(resolve, 200));
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_slow_stream', 'run'));
    await waitFor(() => visibleProgress.some((markdown) => markdown.includes('ANSWER_ONCE')));
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });

  it('renders nothing in a progress stream it already gave up on', async () => {
    // If the stream is still not producing after the grace window we do reply
    // without it — but the stream must then stay empty, or the answer shows up
    // twice as soon as it catches up.
    const gate = deferred<void>();
    const setContent = vi.fn(async () => {});
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'ANSWER_ONCE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await gate.promise;
        await producer?.({ setContent });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stuck_stream', 'run'));
    await waitFor(() => h.channel.sent.length === 1, 6000);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(lastMarkdown(h.channel)).toContain('ANSWER_ONCE');
    expect(h.channel.sent).toHaveLength(1);
    expect(setContent).not.toHaveBeenCalled();
  }, 15_000);

  it('still sends the final reply when the progress stream fails at completion', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const h = await createHarness({
      events: [
        { type: 'text', delta: 'progress update' },
        { type: 'final_text', content: 'FINAL_AFTER_STREAM_FAILURE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}) });
        throw new Error('progress stream failed');
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stream_fail', 'run'));
    await waitFor(() => h.channel.sent.length === 2);

    expect(markdownAt(h.channel, 0)).toContain('FINAL_AFTER_STREAM_FAILURE');
    expect(markdownAt(h.channel, 1)).toBe('🏁 Over');
    expect(
      fail.mock.calls.some(
        (call) =>
          call[0] === 'stream' &&
          call[1] instanceof Error &&
          call[1].message === 'progress stream failed' &&
          (call[2] as { step?: string } | undefined)?.step === 'progress-stream',
      ),
    ).toBe(true);
  });

  it('does not record delivery when the final send has no message receipt', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const h = await createHarness({
      events: [
        { type: 'final_text', content: 'FINAL_WITHOUT_RECEIPT' },
        { type: 'done', terminationReason: 'normal' },
      ],
      send: async () => ({ messageId: '' }),
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}) });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_receipt', 'run'));
    await waitFor(() =>
      fail.mock.calls.some(
        (call) => call[1] instanceof Error && call[1].message.includes('missing message receipt'),
      ),
    );

    expect(
      info.mock.calls.some((call) => call[0] === 'outbound' && call[1] === 'sent'),
    ).toBe(false);
  });

  it('sends one dedicated final reply card after progress completes in card mode', async () => {
    const progressCards: unknown[] = [];
    const h = await createHarness({
      messageReply: 'card',
      events: [
        { type: 'text', delta: 'progress update' },
        { type: 'final_text', content: 'FINAL_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          card?: { producer?: (ctrl: { update(next: unknown): Promise<void> }) => Promise<void> };
        }).card?.producer;
        await producer?.({
          update: vi.fn(async (next: unknown) => {
            progressCards.push(next);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_card_final', 'run'));
    await waitFor(() => h.channel.sent.length === 2);

    // Intermediate agent messages stream as progress; the final answer never
    // leaks into the progress card (it is held back for the dedicated reply).
    const progressJson = JSON.stringify(progressCards);
    expect(progressJson).toContain('progress update');
    expect(progressJson).not.toContain('FINAL_SENTINEL');

    // The terminal answer arrives as exactly one non-streaming card send.
    expect(h.channel.sent).toHaveLength(2);
    const finalJson = JSON.stringify(h.channel.sent[0]?.content);
    expect(finalJson).toContain('FINAL_SENTINEL');
    expect(finalJson).not.toContain('progress update');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_card_final' });
    expect(markdownAt(h.channel, 1)).toBe('🏁 Over');
  });
});

async function createHarness(options: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  send?: SendFn;
  /** One run's events, or one array per run. */
  events?: FakeAgentEvents;
  messageReply?: 'card' | 'markdown' | 'text';
  cotMessages?: 'off' | 'brief' | 'detailed';
  /** Codex holds its answer back for a dedicated final reply; Claude streams it. */
  agentKind?: 'claude' | 'codex';
  followUpMode?: 'queue' | 'interrupt';
  steer?: (prompt: string, images?: readonly string[]) => Promise<boolean>;
  holdOpen?: boolean;
} = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('markdown-stream-startup-failure-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind ?? 'codex',
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedUsers: ['ou_user'],
    },
    codex: {
      binaryPath: '/usr/local/bin/codex',
    },
    ...(
      options.messageReply || options.cotMessages
        ? {
            preferences: {
              ...(options.messageReply ? { messageReply: options.messageReply } : {}),
              ...(options.cotMessages ? { cotMessages: options.cotMessages } : {}),
            },
          }
        : {}
    ),
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    id: 'codex',
    displayName: 'Codex',
    events: options.events ?? [
      [
        {
          type: 'error',
          message: 'codex exited with code 1: Error loading config.toml',
          terminationReason: 'failed',
        },
      ],
      [{ type: 'done', terminationReason: 'normal' }],
    ],
    followUpMode: options.followUpMode,
    steer: options.steer,
    holdOpen: options.holdOpen,
  });
  const channel = createFakeLarkChannel(options);
  sdkMock.channel = channel;
  const controls = createControls(profileConfig);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    channel,
    agent,
    sessions,
    workspaces,
    profileConfig,
    controls,
  };
}

async function startTestBridge(h: {
  tmp: TmpProfile;
  sessionCatalog?: SessionCatalog;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: ReturnType<typeof createControls>;
}): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    appPaths: { mediaDir: join(h.tmp.profile, 'media'), secretsFile: join(h.tmp.profile, 'secrets.enc'), keystoreSaltFile: join(h.tmp.profile, 'salt') },
    agent: h.agent,
    sessions: h.sessions,
    sessionCatalog: h.sessionCatalog,
    workspaces: h.workspaces,
    controls: h.controls,
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(harnessOptions: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  send?: SendFn;
} = {}): FakeLarkChannel {
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  const channel: FakeLarkChannel = {
    handlers,
    sent,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: {
          application: {
            get: vi.fn(async () => ({
              data: { app: { owner: { owner_id: 'ou_owner' } } },
            })),
          },
        },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageReaction: {
            create: vi.fn(harnessOptions.reactionCreate ?? (async () => ({ data: { reaction_id: 'reaction_1' } }))),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    fetchRawMessage: vi.fn(async (messageId: string) => [{
      message_id: messageId, msg_type: 'text',
      body: { content: JSON.stringify({ text: 'quoted requirements' }) },
      sender: { id: 'ou_user' },
    }]),
    downloadResourceToFile: vi.fn(async (_messageId, key, kind, path) => {
      await writeFile(path, `fixture ${key}`);
      return { contentType: kind === 'image' ? 'image/png' : 'application/pdf' };
    }),
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      if (harnessOptions.send) return harnessOptions.send(chatId, content, options);
      return { messageId: `sent_${sent.length}` };
    },
    stream: harnessOptions.stream ?? (async () => {
      await new Promise<void>(() => {});
    }),
    async addReaction(messageId, emojiType) {
      const r = await channel.rawClient.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      return (r as { data?: { reaction_id?: string } })?.data?.reaction_id ?? '';
    },
    async removeReaction(messageId, reactionId) {
      await channel.rawClient.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    },
  };
  return channel;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'codex',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(messageId: string, content: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentionedBot: false,
    createTime: 1760000001000,
  } as unknown as NormalizedMessage;
}

function lastMarkdown(channel: FakeLarkChannel): string {
  return markdownAt(channel, channel.sent.length - 1);
}

function markdownAt(channel: FakeLarkChannel, index: number): string {
  const content = channel.sent[index]?.content as { markdown?: string } | undefined;
  expect(content?.markdown).toBeTypeOf('string');
  return content?.markdown ?? '';
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
