import { ActivityCancellationType, CancellationScope, continueAsNew, defineQuery, defineSignal, isCancellation, proxyActivities, setHandler, sleep } from '@temporalio/workflow';
import type { ScheduleResult, ScheduleState, SignedSchedule } from './contracts';

const { executeLocalSchedule } = proxyActivities<{
  executeLocalSchedule(input: SignedSchedule): Promise<ScheduleResult>;
}>({ startToCloseTimeout: '24 hours', heartbeatTimeout: '45 seconds', retry: { maximumAttempts: 1 }, cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED });

export async function localBridgeSchedule(
  input: SignedSchedule,
  previous?: Pick<ScheduleState, 'nextRunAt' | 'completedRuns' | 'lastResult'>,
): Promise<ScheduleState> {
  const state: ScheduleState = { phase: 'waiting', nextRunAt: input.job.spec.at, completedRuns: 0, ...previous };
  const scope = new CancellationScope();
  setHandler(defineQuery<ScheduleState>('scheduleState'), () => state);
  setHandler(defineSignal('cancelSchedule'), () => { state.phase = 'cancel_requested'; scope.cancel(); });
  try {
    await scope.run(async () => {
      await sleep(Math.max(0, Date.parse(state.nextRunAt) - Date.now()));
      state.phase = 'running';
      do {
        state.lastResult = await executeLocalSchedule(input);
        if (state.lastResult.status === 'deferred') { state.phase = 'waiting'; await sleep('10 seconds'); state.phase = 'running'; }
      } while (state.lastResult.status === 'deferred');
      state.phase = state.lastResult.status;
      if (state.lastResult.status !== 'completed') return;
      state.completedRuns++;
      if (input.job.spec.everySeconds !== undefined) {
        // Coalesce missed intervals; never replay a burst after this node was offline.
        state.nextRunAt = new Date(Math.max(Date.parse(state.nextRunAt), Date.now()) + input.job.spec.everySeconds * 1000).toISOString();
        await continueAsNew<typeof localBridgeSchedule>(input, {
          nextRunAt: state.nextRunAt, completedRuns: state.completedRuns, lastResult: state.lastResult,
        });
      }
    });
  } catch (error) {
    if (!isCancellation(error)) throw error;
    state.phase = 'canceled';
  }
  return state;
}
