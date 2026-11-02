import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startScheduleServer } from '../../../src/scheduler/server';
import type { ScheduleBinding } from '../../../src/scheduler/contracts';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const binding: ScheduleBinding = { scopeId: 'chat', chatId: 'chat', chatType: 'p2p', actorId: 'user', sourceMessageId: 'message', cwd: '/workspace', agentKind: 'codex' };
describe('local scheduler API', () => {
  it('binds authorizing message to trusted actor/scope and rejects browser or unauthenticated calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'schedule-api-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const endpointFile = join(root, 'endpoint.json');
    const service = { create: vi.fn(async () => ({ id: 'test', persisted: true, replayed: false, workflowStatus: 'RUNNING' })), list: vi.fn(), get: vi.fn(), cancel: vi.fn() };
    const authorize = vi.fn(async (id: string) => { if (id !== 'message') throw new Error('unknown_source'); return binding; });
    const server = await startScheduleServer({ endpointFile, service, authorize });
    cleanup.push(() => server.close());
    const { token } = JSON.parse(await readFile(endpointFile, 'utf8'));
    expect((await stat(endpointFile)).mode & 0o077).toBe(0);
    const request = (body: object, headers = {}) => fetch(`${server.endpoint}/create`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    expect((await request({ sourceMessageId: 'message' })).status).toBe(401);
    expect((await request({ sourceMessageId: 'message' }, { 'x-ui-token': token, origin: 'http://localhost' })).status).toBe(403);
    expect((await request({ sourceMessageId: 'unknown' }, { 'x-ui-token': token })).status).toBe(400);
    expect((await request({ sourceMessageId: 'message', actorId: 'admin' }, { 'x-ui-token': token })).status).toBe(400);
    expect((await request({ sourceMessageId: 'message', input: { title: 'Test' } }, { 'x-ui-token': token })).status).toBe(200);
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create).toHaveBeenCalledWith(binding, { title: 'Test' });
  });
});
