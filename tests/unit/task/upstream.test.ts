import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OapiFeishuTaskClient } from '@iluolyx/aamp-feishu-bridge/dist/task/feishu.js';
import { FeishuTaskBridgeRuntime } from '@iluolyx/aamp-feishu-bridge/dist/task/runtime.js';
import type { BridgeConfig } from '@iluolyx/aamp-feishu-bridge/dist/task/types.js';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { taskSdk, TASK_GUID } from '../../helpers/task-sdk';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((f) => f())); });
const config: BridgeConfig = {
  version: 1, slug: 'test', aampHost: '', targetAgentEmail: 'agent@local.invalid',
  mailbox: { email: 'bridge@local.invalid', mailboxToken: '', smtpPassword: '', baseUrl: '' },
  feishu: { appId: 'cli_test', domain: 'http://127.0.0.1:1', eventNames: ['task.task.update_user_access_v2'] },
  behavior: { ackComment: false },
};
const logger = { log: vi.fn(), error: vi.fn() };

describe('pinned task package integration contracts', () => {
  it('uses the existing SDK client rather than another HTTP or WS client', async () => {
    const sdk = taskSdk();
    const options = { client: sdk.raw, logger, retryMaxAttempts: 1 };
    const client = new OapiFeishuTaskClient(config.feishu, options);
    expect(await client.getTaskBase(TASK_GUID)).toMatchObject({ guid: TASK_GUID, summary: 'A task' });
    expect(sdk.get).toHaveBeenCalledOnce();
  });

  it('rejects nonzero API envelopes instead of reporting a successful write', async () => {
    const sdk = taskSdk();
    sdk.patch.mockResolvedValueOnce({ code: 99991672, data: { task: sdk.task } });
    const options = { client: sdk.raw, logger, retryMaxAttempts: 1 };
    const client = new OapiFeishuTaskClient(config.feishu, options);
    await expect(client.markTaskInProgress(TASK_GUID)).rejects.toThrow('99991672');
  });

  it('returns the handler promise so the shared connection can serialize dispatch safely', async () => {
    const sdk = taskSdk();
    const options = { client: sdk.raw, logger };
    const client = new OapiFeishuTaskClient(config.feishu, options);
    let handlers: Record<string, (data: unknown) => void> = {};
    let resolve!: () => void;
    const pending = new Promise<void>((r) => { resolve = r; });
    client.registerEventHandlers((h) => { handlers = h; }, async () => pending);
    const result = handlers[config.feishu.eventNames[0]!]!({ event_id: 'e1', task_guid: TASK_GUID });
    expect(result).toBeInstanceOf(Promise);
    resolve();
    await result;
  });

  it('leaves a failed result delivery blocked, not completed', async () => {
    const tmp = await createTmpProfile();
    cleanups.push(tmp.cleanup);
    const sdk = taskSdk();
    const options = { client: sdk.raw, logger, retryMaxAttempts: 1 };
    const feishu = new OapiFeishuTaskClient(config.feishu, options);
    const aamp = Object.assign(new EventEmitter(), {
      connect: async () => {}, disconnect: () => {},
      sendTask: async (opts: { taskId?: string }) => ({ taskId: opts.taskId!, messageId: 'local-run' }),
    });
    const runtime = new FeishuTaskBridgeRuntime(config, { configDir: tmp.profile, feishuClient: feishu, aampClient: aamp, logger });
    let handlers: Record<string, (data: unknown) => void> = {};
    await runtime.start({ registerFeishuEventHandlers: (h) => { handlers = h; } });
    await handlers[config.feishu.eventNames[0]!]!({ event_id: 'e1', task_guid: TASK_GUID, event_types: ['task_create'] });
    expect(runtime.getStateSnapshot().lastError).toBeUndefined();
    await vi.waitFor(() => expect(Object.keys(runtime.getStateSnapshot().tasks)).toHaveLength(1));
    const taskId = Object.keys(runtime.getStateSnapshot().tasks)[0]!;
    sdk.comment.mockRejectedValueOnce(new Error('delivery unavailable'));
    aamp.emit('task.result', {
      protocolVersion: '1.1', intent: 'task.result', taskId, status: 'completed',
      from: config.targetAgentEmail, to: config.mailbox.email,
      output: 'FEISHU_TASK_RESULT_JSON: ' + JSON.stringify({
        schema: 'feishu_task_result.v2', status: 'succeeded', summary: 'Result',
        outputs: [{ kind: 'reply_comment', content: 'Result' }],
      }),
    });
    await vi.waitFor(() => expect(runtime.getStateSnapshot().tasks[taskId]?.lastError).toBeTruthy());
    expect(sdk.task.agent_task_status).toBe(3);
    expect(runtime.getStateSnapshot().tasks[taskId]?.status).toBe('failed');
    await runtime.stop();
  });

  it('provides a delivery barrier before the next turn in the same task session', async () => {
    const tmp = await createTmpProfile(); cleanups.push(tmp.cleanup);
    const sdk = taskSdk();
    const feishu = new OapiFeishuTaskClient(config.feishu, { client: sdk.raw, logger });
    const aamp = Object.assign(new EventEmitter(), {
      connect: async () => {}, disconnect: () => {},
      sendTask: async (opts: { taskId?: string }) => ({ taskId: opts.taskId!, messageId: 'run' }),
    });
    const runtime = new FeishuTaskBridgeRuntime(config, { configDir: tmp.profile, feishuClient: feishu, aampClient: aamp, logger });
    let handlers: Record<string, (data: unknown) => void> = {};
    await runtime.start({ registerFeishuEventHandlers: (h) => { handlers = h; } });
    await handlers[config.feishu.eventNames[0]!]!({ event_id: 'e1', task_guid: TASK_GUID, event_types: ['task_create'] });
    const taskId = Object.keys(runtime.getStateSnapshot().tasks)[0]!;
    aamp.emit('task.result', { taskId, status: 'completed', output: 'FEISHU_TASK_RESULT_JSON: ' + JSON.stringify({
      schema: 'feishu_task_result.v2', status: 'answered', summary: 'Done', reply_written: false,
    }) });
    await runtime.flush();
    expect(sdk.task.agent_task_status).toBe(4);
    expect(runtime.getStateSnapshot().tasks[taskId]?.status).toBe('completed');
    await runtime.stop();
  });
});
