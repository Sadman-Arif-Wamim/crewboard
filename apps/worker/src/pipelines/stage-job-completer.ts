// Tells Temporal how a stage job ended (ADR 0032). The runner's completion and its event commit
// together, and the outbox delivers the event at least once, so no crash between the commit and
// Temporal hearing of it can lose a completion.
import { stageVerdict } from '@crewboard/app';
import { readStageAttempt, type OutboxConsumer } from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import { ActivityNotFoundError, ApplicationFailure, type Client } from '@temporalio/client';
import type { PlannerReport } from '../activities/planner-activities.ts';
import { agentStageRole, stageFailedType, stageReport } from './planned-stages.ts';

/** The job an event says has ended; undefined for every other event. */
function endedJobId(event: {
  readonly type: string;
  readonly payload: unknown;
}): string | undefined {
  if (event.type !== 'stage_job.completed' && event.type !== 'stage_job.abandoned') {
    return undefined;
  }
  // Delivery has already upcast and checked the payload; this gives it its type.
  const payload = eventCatalogue[event.type].checkLatest(event.payload);
  if (!payload.ok) {
    throw new Error(payload.error.message);
  }
  return payload.value.job_id;
}

/**
 * The outbox consumer that completes or fails the activity attempt waiting for a stage job, by the
 * task token stored with the job. A token names one attempt, so it can never complete a later one.
 * Idempotent: Temporal answers "not found" for an attempt that has ended, which a redelivery, a
 * timeout or a finished workflow all lead to, and nothing is left to do then. Any other error is
 * thrown, so the event is delivered again.
 */
export function stageJobCompleter(deps: { readonly client: Client }): OutboxConsumer {
  return {
    name: 'stage-job-completer',
    consume: async (transaction, event, signal) => {
      const jobId = endedJobId(event);
      if (jobId === undefined) {
        return;
      }
      const attempt = await readStageAttempt(transaction, jobId);
      if (attempt === undefined) {
        throw new Error('An event names a stage job that does not exist.');
      }
      const { job, taskToken } = attempt;
      if (taskToken === null) {
        return;
      }
      // A planner's job plans a brief, and passes once it proposed a plan (ADR 0037).
      const verdict = stageVerdict(
        job,
        job.subject.kind === 'brief' ? 'plan' : agentStageRole(job.stage),
      );
      if (verdict === undefined) {
        throw new Error('An event says a stage job ended, but it is still open.');
      }
      const { activity } = deps.client;
      try {
        await deps.client.withAbortSignal(signal, () =>
          verdict.kind === 'failed'
            ? activity.fail(
                taskToken,
                ApplicationFailure.create({
                  message: verdict.reason,
                  type: stageFailedType,
                  nonRetryable: !verdict.retryable,
                }),
              )
            : activity.complete(
                taskToken,
                job.subject.kind === 'brief'
                  ? ({ kind: 'planned' } satisfies PlannerReport)
                  : stageReport(job.id, verdict),
              ),
        );
      } catch (error) {
        if (error instanceof ActivityNotFoundError) {
          return;
        }
        throw error;
      }
    },
  };
}
