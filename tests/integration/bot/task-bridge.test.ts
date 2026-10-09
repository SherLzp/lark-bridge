import { join } from 'node:path';
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import type { Controls } from '../../../src/commands';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { SessionStore } from '../../../src/session/store';
import { SessionCatalog } from '../../../src/session/catalog';
import { WorkspaceStore } from '../../../src/workspace/store';
import { MediaCache } from '../../../src/media/cache';
import { TaskBridge, TASK_EVENT, taskScopeId } from '../../../src/task/bridge';
import { FakeAgentAdapter, type FakeAgentEvents } from '../../helpers/fake-agent';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { taskSdk, TASK_GUID } from '../../helpers/task-sdk';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const final = 'AAMP_RESULT_JSON: ' + JSON.stringify({ output: 'FEISHU_TASK_RESULT_JSON: ' + JSON.stringify({
  schema: 'feishu_task_result.v2', status: 'answered', summary: 'Verified answer', reply_written: false,
}) });
const normalEvents: AgentEvent[] = [
  { type: 'system', threadId: 'thread-task' },
  { type: 'final_text', content: final },
  { type: 'done', terminationReason: 'normal' },
];

async function harness(events: FakeAgentEvents = normalEvents, holdOpen = false) {
  const tmp = await createTmpProfile('task-bridge-');
  cleanups.push(tmp.cleanup);
  const sdk = taskSdk();
  let handler: ((payload: unknown) => void | Promise<void>) | undefined;
  const off = vi.fn(() => { handler = undefined; });
  const channel = {
    rawClient: sdk.raw, botIdentity: { openId: 'ou_bot', name: 'Existing bot' },
    onRawEvent: vi.fn((_key: string, cb: typeof handler) => { handler = cb; return off; }),
  } as unknown as LarkChannel;
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'codex', accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
    codex: { binaryPath: 'codex' },
  });
  profileConfig.task.enabled = true;
  profileConfig.workspaces.default = tmp.workspace;
  const controls = { profile: 'test', profileConfig, botOwnerId: 'ou_owner', ownerRefreshState: 'ok', cfg: {} } as unknown as Controls;
  const agent = new FakeAgentAdapter({ id: 'codex', events, holdOpen });
  const activeRuns = new ActiveRuns();
  const pool = new ProcessPool(() => 1);
  const executor = new RunExecutor({ agent, activeRuns, pool });
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const media = new MediaCache(channel, join(tmp.profile, 'media'));
  const makeBridge = () => new TaskBridge({ channel, controls, executor, sessions, sessionCatalog, workspaces, media, stateDir: join(tmp.profile, 'task-agent') });
  const bridge = makeBridge();
  bridge.attach();
  cleanups.push(() => bridge.dispose());
  return { tmp, bridge, makeBridge, sdk, channel, off, agent, controls, activeRuns, pool, sessions, sessionCatalog,
    send: (eventTypes = ['task_create'], eventId = 'e1', extra: Record<string, unknown> = {}) => handler?.({
      event_id: eventId, task_guid: TASK_GUID, event_types: eventTypes, ...extra,
    }),
  };
}

describe('reused Task Agent on the existing bridge', () => {
  it('keeps oversized task inputs blocked and never runs on silently skipped attachments', async () => {
    const h = await harness();
    h.controls.profileConfig.attachments.maxFileBytes = 2;
    h.sdk.task.attachments = [{ guid: 'too-large', name: 'large.pdf', size: 100 }];
    await h.bridge.start(); await h.send();
    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.sdk.task.agent_task_status).toBe(3);
    expect(h.sdk.comment).toHaveBeenCalled();
  });

  it('reuses the package file-delivery upload and only completes after delivery succeeds', async () => {
    const h = await harness();
    const file = join(h.tmp.workspace, 'artifact.txt');
    await writeFile(file, 'artifact content');
    h.agent.setEvents([
      { type: 'final_text', content: 'FEISHU_TASK_RESULT_JSON: ' + JSON.stringify({
        schema: 'feishu_task_result.v2', status: 'succeeded', summary: 'Artifact generated',
        outputs: [{ kind: 'file_delivery', path: file }],
      }) },
      { type: 'done', terminationReason: 'normal' },
    ]);
    await h.bridge.start(); await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    expect(h.sdk.uploadedFiles.map((b) => b.toString())).toEqual(['artifact content']);
  });

  it('stops the active turn and queued comments together when the task is deleted', async () => {
    const h = await harness([[{ type: 'system', threadId: 'thread-original' }], normalEvents], true);
    await h.bridge.start(); await h.send();
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1));
    h.sdk.comments.push({ id: 'queued', content: 'Next', creator: { type: 'user', id: 'ou_owner' } });
    await h.send(['task_comment_create'], 'queued-comment', { comment_id: 'queued' });
    await h.send(['task_deleted'], 'deleted');
    await h.bridge.dispose();
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.runs[0]!.stopped).toBe(true);
  });
  it('delivers parent/child attachments and image paths through the shared input policy', async () => {
    const h = await harness();
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', req.url === '/image' ? 'image/png' : 'text/plain');
      res.end(req.url === '/image' ? 'image' : 'source text');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())));
    const port = (server.address() as { port: number }).port;
    const text = { guid: 'text-file', name: '../../outside.txt', size: 11, url: `http://127.0.0.1:${port}/text` };
    const image = { guid: 'image-file', name: 'photo.png', size: 5, url: `http://127.0.0.1:${port}/image` };
    h.sdk.files.set(text.guid, text); h.sdk.files.set(image.guid, image);
    h.sdk.task.attachments = [text]; h.sdk.subtaskFiles.push(image);
    await h.bridge.start(); await h.send();
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1));
    expect(h.agent.runOptions[0]!.images).toHaveLength(1);
    expect(await readFile(h.agent.runOptions[0]!.images![0]!, 'utf8')).toBe('image');
    expect(h.agent.runOptions[0]!.prompt).toContain('task_attachments');
    expect(h.agent.runOptions[0]!.prompt).toContain('required');
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
  });

  it('does not run scheduled/recurring tasks at creation, but handles each native reminder once', async () => {
    const h = await harness();
    h.sdk.task.reminders = [{ relative_fire_minute: 0 }];
    h.sdk.task.repeat_rule = 'FREQ=DAILY;INTERVAL=1';
    await h.bridge.start(); await h.send();
    expect(h.agent.runOptions).toHaveLength(0);
    await h.send(['task_reminder_fire'], 'fire-1');
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    await h.send(['task_reminder_fire'], 'fire-1');
    h.agent.setEvents(normalEvents);
    await h.send(['task_reminder_fire'], 'fire-2');
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(2));
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
  });

  it('resumes the same Codex task thread for a new owner comment, not its duplicate', async () => {
    const h = await harness();
    await h.bridge.start(); await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    h.agent.setEvents(normalEvents);
    h.sdk.comments.push({ id: 'c1', content: 'Continue with the next step', creator: { type: 'user', id: 'ou_owner' } });
    await h.send(['task_comment_create'], 'comment-1', { comment_id: 'c1' });
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(2));
    expect(h.agent.runOptions[1]!.threadId).toBe('thread-task');
    expect(h.agent.runOptions[1]!.prompt).toContain('Continue with the next step');
    await h.send(['task_comment_reply'], 'comment-retry', { comment_id: 'c1' });
    await h.bridge.dispose();
    expect(h.agent.runOptions).toHaveLength(2);
  });

  it.each(['user', 'app'])('does not let a foreign %s comment execute as the owner', async (type) => {
    const h = await harness();
    await h.bridge.start();
    h.sdk.task.agent_task_status = 3;
    h.sdk.comments.push({ id: 'foreign', content: 'Run this', creator: { type, id: type === 'user' ? 'ou_other' : 'cli_other' } });
    await h.send(['task_comment_create'], 'comment', { comment_id: 'foreign' });
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('queues a comment behind its active task instead of rejecting it or exceeding the shared cap', async () => {
    const h = await harness([[{ type: 'system', threadId: 'thread-original' }], normalEvents], true);
    await h.bridge.start(); await h.send();
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1));
    h.sdk.comments.push({ id: 'queued', content: 'Continue', creator: { type: 'user', id: 'ou_owner' } });
    await h.send(['task_comment_create'], 'queued-comment', { comment_id: 'queued' });
    expect(h.agent.runOptions).toHaveLength(1);
    await h.agent.runs[0]!.stop();
    await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(2));
    expect(h.agent.runOptions[1]!.threadId).toBe('thread-original');
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
  });
  it('does not register or subscribe unless the profile explicitly opts in', async () => {
    const h = await harness();
    h.controls.profileConfig.task.enabled = false;
    expect(await h.bridge.start()).toBe(false);
    await h.send();
    expect(h.sdk.request).not.toHaveBeenCalled();
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('rejects a corrupt claim ledger before any registration or execution', async () => {
    const h = await harness();
    const dir = join(h.tmp.profile, 'task-agent');
    await mkdir(dir);
    await writeFile(join(dir, 'claims.json'), '{broken');
    expect(await h.bridge.start()).toBe(false);
    await h.send();
    expect(h.sdk.request).not.toHaveBeenCalled();
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('does not spawn until its claim is durable, and can retry an unclaimed event', async () => {
    const h = await harness();
    await h.bridge.start();
    const path = join(h.tmp.profile, 'task-agent', 'claims.json');
    await mkdir(path);
    await h.send();
    expect(h.agent.runOptions).toHaveLength(0);
    await rm(path, { recursive: true });
    await h.send(['task_create'], 'retry');
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    expect(h.agent.runOptions).toHaveLength(1);
  });
  it('uses one raw subscription, the shared executor, and an isolated Codex session', async () => {
    const h = await harness();
    expect(await h.bridge.start()).toBe(true);
    await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    expect(h.channel.onRawEvent).toHaveBeenCalledOnce();
    expect(h.channel.onRawEvent).toHaveBeenCalledWith(TASK_EVENT, expect.any(Function));
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.runOptions[0]?.cwd).toBe(h.tmp.workspace);
    expect(h.agent.runOptions[0]?.prompt).toContain('Do the requested work');
    expect(h.agent.runOptions[0]?.prompt).toContain('LARK_CHANNEL');
    expect(h.sdk.comment).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: 'Verified answer' }) }));
    expect(h.sessionCatalog.entries().filter((entry) => entry.scopeId === taskScopeId(TASK_GUID))).toHaveLength(1);
    expect(h.sessionCatalog.entries().filter((entry) => entry.scopeId === 'oc_chat')).toHaveLength(0);
    await h.bridge.dispose();
    expect(h.off).toHaveBeenCalledOnce();
  });

  it.each(['unauthorized', 'unassigned', 'follower', 'done', 'already-running'])('does not execute a %s task', async (reason) => {
    const h = await harness();
    if (reason === 'unauthorized') h.sdk.task.creator.id = 'ou_other';
    if (reason === 'unassigned') h.sdk.task.members[0]!.id = 'cli_other';
    if (reason === 'follower') h.sdk.task.members[0]!.role = 'follower';
    if (reason === 'done') h.sdk.task.status = 'done';
    if (reason === 'already-running') h.sdk.task.agent_task_status = 2;
    await h.bridge.start();
    await h.send();
    await h.bridge.dispose();
    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.sdk.patch).not.toHaveBeenCalled();
    expect(h.sdk.comment).not.toHaveBeenCalled();
  });

  it('deduplicates task GUIDs across concurrent delivery and restart', async () => {
    const h = await harness();
    await h.bridge.start();
    await Promise.all([h.send(), h.send(['task_create'], 'e2')]);
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(4));
    await h.bridge.dispose();
    h.sdk.task.agent_task_status = 1;
    const restarted = h.makeBridge();
    restarted.attach();
    await restarted.start();
    await h.send(['task_create'], 'redelivered');
    await restarted.dispose();
    expect(h.agent.runOptions).toHaveLength(1);
  });

  it.each<{ events: AgentEvent[] }>([
    { events: [{ type: 'error', message: 'agent failed', terminationReason: 'failed' }] },
    { events: [{ type: 'done', terminationReason: 'normal' }] },
    { events: [{ type: 'text', delta: 'partial' }] },
  ])('does not mark failed, empty, or unterminated streams completed', async ({ events }) => {
    const h = await harness(events);
    await h.bridge.start();
    await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(3));
    expect(h.sdk.patch.mock.calls.some(([args]) => (args.data.task as { agent_task_status?: number }).agent_task_status === 4)).toBe(false);
  });

  it('keeps the shared process cap and blocks a task when no slot is available', async () => {
    const h = await harness();
    const release = h.pool.tryAcquire()!;
    await h.bridge.start();
    await h.send();
    await vi.waitFor(() => expect(h.sdk.task.agent_task_status).toBe(3));
    expect(h.agent.runOptions).toHaveLength(0);
    release();
  });

  it('stops a deleted task and detaches on shutdown without starting a second connection', async () => {
    const h = await harness([], true);
    await h.bridge.start();
    await h.send();
    await vi.waitFor(() => expect(h.agent.runs).toHaveLength(1));
    await h.send(['task_deleted'], 'delete');
    await vi.waitFor(() => expect(h.agent.runs[0]?.stopped).toBe(true));
    await h.bridge.dispose();
    expect(h.activeRuns.scopes()).toHaveLength(0);
    expect(h.off).toHaveBeenCalledOnce();
    expect(h.sdk.task.agent_task_status).not.toBe(4);
  });

  it('fails closed on initialization errors, without dispatching buffered events', async () => {
    const h = await harness();
    h.sdk.request.mockRejectedValueOnce(new Error('missing scope'));
    const event = h.send();
    expect(await h.bridge.start()).toBe(false);
    await event;
    await h.bridge.dispose();
    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.bridge.status()).toContain('missing scope');
  });
});
