import { createHmac, timingSafeEqual } from 'node:crypto';
import { Client, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { cancelSignal, digest, parseSchedule, schedulePrefix, stateQuery, workflowType, type ScheduleBinding, type ScheduleJob, type ScheduleState, type SignedSchedule } from './contracts';

export class ScheduleService {
  constructor(readonly client: Client, readonly queue: string, private readonly signingKey: string) {}

  sign(job: ScheduleJob): SignedSchedule {
    return { job, signature: createHmac('sha256', this.signingKey).update(JSON.stringify(job)).digest('hex') };
  }
  verify(input: SignedSchedule, workflowId: string): ScheduleJob {
    const job = input?.job;
    if (!job || job.version !== 1 || job.queue !== this.queue || job.id !== workflowId || typeof input.signature !== 'string') throw new Error('schedule_invalid_authority');
    const expected = Buffer.from(this.sign(job).signature);
    const supplied = Buffer.from(input.signature);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new Error('schedule_invalid_authority');
    return job;
  }
  prefix(binding: ScheduleBinding): string {
    return schedulePrefix(this.queue, binding.scopeId, binding.actorId);
  }
  private own(binding: ScheduleBinding, id: string): void {
    if (!id.startsWith(this.prefix(binding)) || !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('schedule_not_in_current_scope');
  }
  async create(binding: ScheduleBinding, input: unknown) {
    // Normalize before lookup, but allow a retry of a previously committed, now-past instant.
    const spec = parseSchedule(input, -Infinity);
    const id = `${this.prefix(binding)}${digest(spec.key)}`;
    const requestDigest = digest(JSON.stringify([spec, binding.scopeId, binding.actorId, binding.cwd, binding.agentKind]));
    const handle = this.client.workflow.getHandle(id);
    const replay = async () => {
      const info = await handle.describe();
      if (info.memo?.requestDigest !== requestDigest) throw new Error('schedule_idempotency_conflict');
      return { id, persisted: true, replayed: true, workflowStatus: info.status.name };
    };
    try { return await replay(); } catch (error) { if (!(error instanceof WorkflowNotFoundError)) throw error; }
    if (Date.parse(spec.at) <= Date.now()) throw new Error('schedule_at_must_be_future');
    const job: ScheduleJob = { version: 1, id, queue: this.queue, binding, spec };
    try {
      await this.client.workflow.start(workflowType, {
        workflowId: id, taskQueue: this.queue, args: [this.sign(job)],
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
        memo: { title: spec.title, at: spec.at, everySeconds: spec.everySeconds ?? null, requestDigest },
      });
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return replay();
      throw error;
    }
    return { id, persisted: true, replayed: false, workflowStatus: 'RUNNING' };
  }
  async list(binding: ScheduleBinding) {
    const rows = [];
    for await (const info of this.client.workflow.list({ query: `WorkflowId STARTS_WITH "${this.prefix(binding)}"`, pageSize: 100 })) {
      rows.push({ id: info.workflowId, workflowStatus: info.status.name, title: info.memo?.title, at: info.memo?.at, everySeconds: info.memo?.everySeconds });
      if (rows.length === 100) break;
    }
    return { schedules: rows, limit: 100 };
  }
  async get(binding: ScheduleBinding, id: string) {
    this.own(binding, id);
    const handle = this.client.workflow.getHandle(id);
    const info = await handle.describe();
    if (info.status.name === 'COMPLETED') return { id, workflowStatus: info.status.name, state: await handle.result() as ScheduleState };
    if (info.status.name !== 'RUNNING') return { id, workflowStatus: info.status.name };
    try {
      const state = await this.client.connection.withDeadline(Date.now() + 3000, () => handle.query<ScheduleState>(stateQuery));
      return { id, workflowStatus: info.status.name, state };
    } catch {
      return { id, workflowStatus: info.status.name, stateAvailable: false };
    }
  }
  async cancel(binding: ScheduleBinding, id: string) {
    this.own(binding, id);
    const handle = this.client.workflow.getHandle(id);
    const info = await handle.describe();
    if (info.status.name !== 'RUNNING') return this.get(binding, id);
    await handle.signal(cancelSignal);
    return { id, cancellationRequested: true, completed: false };
  }
}
