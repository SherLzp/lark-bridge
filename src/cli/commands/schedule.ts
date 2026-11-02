import type { Command } from 'commander';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveAppPaths } from '../../config/app-paths';

export async function callSchedule(operation: string, request: unknown): Promise<unknown> {
  const rootDir = process.env.LARK_CHANNEL_HOME;
  const profile = process.env.LARK_CHANNEL_PROFILE;
  if (process.env.LARK_CHANNEL !== '1' || !rootDir || !profile) throw new Error('scheduler_requires_current_bridge_context');
  const paths = resolveAppPaths({ rootDir, profile });
  const path = join(paths.profileDir, 'scheduler-endpoint.json');
  const stat = await lstat(path).catch(() => { throw new Error('scheduler_not_enabled_or_bridge_offline'); });
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077 || stat.uid !== process.getuid?.()))) throw new Error('scheduler_endpoint_not_private');
  const { endpoint, token } = JSON.parse(await readFile(path, 'utf8'));
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('invalid_local_scheduler_endpoint');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('invalid_scheduler_token');
  const response = await fetch(`${url.origin}/${operation}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-token': token },
    body: JSON.stringify(request), signal: AbortSignal.timeout(15000),
  });
  const result = await response.json() as { error?: string };
  if (!response.ok) throw new Error(result.error ?? 'schedule_request_failed');
  return result;
}
export function registerScheduleCommands(program: Command): void {
  const schedule = program.command('schedule').description('Durable Temporal schedules for this local Bridge and conversation');
  schedule.command('create')
    .requiredOption('--message-id <id>', 'Exact authorizing incoming message ID from bridge_context')
    .requiredOption('--title <title>', 'Short task name')
    .requiredOption('--objective <text>', 'Complete instruction for the local Agent; not a shell command')
    .requiredOption('--at <instant>', 'RFC3339 time with Z or explicit offset')
    .requiredOption('--key <key>', 'Stable idempotency key; reuse it after an uncertain response')
    .option('--every-seconds <seconds>', 'Repeat after each successful completion, minimum 60 seconds', Number)
    .action(async (opts) => {
      const { messageId, ...input } = opts;
      console.log(JSON.stringify(await callSchedule('create', { sourceMessageId: messageId, input })));
    });
  for (const operation of ['list', 'get', 'cancel']) {
    const command = schedule.command(operation).requiredOption('--message-id <id>', 'Current incoming message ID for requester and conversation scope');
    if (operation !== 'list') command.argument('<id>', 'Schedule ID');
    command.action(async (...args) => {
      const opts = args[operation === 'list' ? 0 : 1];
      console.log(JSON.stringify(await callSchedule(operation, { sourceMessageId: opts.messageId, ...(operation === 'list' ? {} : { id: args[0] }) })));
    });
  }
}
