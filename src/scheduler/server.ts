import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { readFile, rm } from 'node:fs/promises';
import { writeFileAtomic } from '../platform/atomic-write';
import { checkToken, HttpError, isLocalRequest, readJsonBody, sendJson } from '../ui/http';
import { object, text, type ScheduleBinding } from './contracts';
import type { ScheduleService } from './service';

export async function startScheduleServer(options: {
  endpointFile: string;
  service: Pick<ScheduleService, 'create' | 'get' | 'list' | 'cancel'>;
  authorize: (sourceMessageId: string, operation: string) => Promise<ScheduleBinding>;
}) {
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!isLocalRequest(req) || req.headers.origin) throw new HttpError(403, 'local_cli_only');
      if (!checkToken(req, new URL('http://127.0.0.1'), token)) throw new HttpError(401, 'invalid_scheduler_token');
      if (req.method !== 'POST' || !['/create', '/get', '/list', '/cancel'].includes(url.pathname)) throw new HttpError(404, 'unknown_schedule_operation');
      const body = object(await readJsonBody(req));
      if (Object.keys(body).some(k => !['sourceMessageId', 'input', 'id'].includes(k))) throw new HttpError(400, 'unknown_request_field');
      const binding = await options.authorize(text(body.sourceMessageId, 'source_message_id', 255), url.pathname);
      const result = url.pathname === '/create' ? await options.service.create(binding, body.input)
        : url.pathname === '/list' ? await options.service.list(binding)
        : url.pathname === '/get' ? await options.service.get(binding, text(body.id, 'schedule_id', 255))
        : await options.service.cancel(binding, text(body.id, 'schedule_id', 255));
      sendJson(res, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'schedule_request_failed';
      // Domain errors are codes; never leak remote connection details or payloads.
      sendJson(res, error instanceof HttpError ? error.status : 400, { error: /^[a-z_]+$/.test(message) ? message : 'schedule_backend_unavailable_or_request_failed' });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await writeFileAtomic(options.endpointFile, JSON.stringify({ endpoint, token }), { mode: 0o600 }); }
  catch (error) { server.close(); throw error; }
  return {
    endpoint,
    async close() {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      const current = JSON.parse(await readFile(options.endpointFile, 'utf8').catch(() => '{}'));
      if (current.token === token) await rm(options.endpointFile, { force: true });
    },
  };
}
