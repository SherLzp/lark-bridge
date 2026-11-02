import { createHash } from 'node:crypto';

export interface SchedulerConfig {
  address: string;
  namespace: string;
  workerId: string;
}
export interface ScheduleBinding {
  scopeId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  actorId: string;
  sourceMessageId: string;
  threadId?: string;
  threadAnchorMessageId?: string;
  cwd: string;
  agentKind: 'codex' | 'claude';
}
export interface ScheduleSpec {
  title: string;
  objective: string;
  at: string;
  key: string;
  everySeconds?: number;
}
export interface ScheduleJob {
  version: 1;
  id: string;
  queue: string;
  binding: ScheduleBinding;
  spec: ScheduleSpec;
}
export interface SignedSchedule { job: ScheduleJob; signature: string }
export interface ScheduleResult {
  status: 'completed' | 'failed' | 'canceled' | 'deferred';
  runId?: string;
  messageId?: string;
  error?: string;
}
export interface ScheduleState {
  phase: 'waiting' | 'running' | 'cancel_requested' | ScheduleResult['status'];
  nextRunAt: string;
  completedRuns: number;
  lastResult?: ScheduleResult;
}
export const workflowType = 'localBridgeSchedule';
export const stateQuery = 'scheduleState';
export const cancelSignal = 'cancelSchedule';

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
export function schedulePrefix(queue: string, scope: string, actor: string): string {
  return `bridge-schedule-${digest(queue)}-${digest(JSON.stringify([scope, actor]))}-`;
}
export function validateSchedulerConfig(value: unknown): SchedulerConfig | undefined {
  if (value === undefined) return undefined;
  const r = object(value);
  if (Object.keys(r).some(k => !['address', 'namespace', 'workerId'].includes(k))) throw new Error('scheduler_config_unknown_field');
  const address = text(r.address, 'address', 255);
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(address)) throw new Error('scheduler_requires_loopback_temporal');
  const port = Number(address.split(':').at(-1));
  if (port < 1 || port > 65535) throw new Error('scheduler_invalid_port');
  const namespace = text(r.namespace, 'namespace', 128);
  const workerId = text(r.workerId, 'workerId', 64);
  if (!/^[a-zA-Z0-9_-]+$/.test(namespace) || !/^[a-z0-9][a-z0-9-]*$/.test(workerId)) throw new Error('scheduler_invalid_identity');
  return { address, namespace, workerId };
}
export function parseSchedule(value: unknown, now = Date.now()): ScheduleSpec {
  const r = object(value);
  if (Object.keys(r).some(k => !['title', 'objective', 'at', 'key', 'everySeconds'].includes(k))) throw new Error('schedule_unknown_field');
  const title = text(r.title, 'title', 200);
  const objective = text(r.objective, 'objective', 16000);
  const key = text(r.key, 'key', 128);
  const at = text(r.at, 'at', 64);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(at)) throw new Error('schedule_at_requires_rfc3339_offset');
  const day = new Date(`${at.slice(0, 10)}T00:00:00Z`);
  const instant = Date.parse(at);
  if (!Number.isFinite(instant) || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== at.slice(0, 10)
    || Number(at.slice(11, 13)) > 23 || instant <= now) throw new Error('schedule_at_must_be_valid_future_instant');
  const everySeconds = r.everySeconds;
  if (everySeconds !== undefined && (typeof everySeconds !== 'number' || !Number.isSafeInteger(everySeconds) || everySeconds < 60 || everySeconds > 31536000)) {
    throw new Error('schedule_interval_must_be_60_to_31536000_seconds');
  }
  return { title, objective, at: new Date(instant).toISOString(), key, ...(everySeconds !== undefined ? { everySeconds: everySeconds as number } : {}) };
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected_json_object');
  return value as Record<string, unknown>;
}
export function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`invalid_${name}`);
  return value.trim();
}
