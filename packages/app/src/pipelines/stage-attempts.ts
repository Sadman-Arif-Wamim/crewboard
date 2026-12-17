// The stage jobs a ticket's pipeline creates, and what their results mean for it (ADRs 0032 and
// 0033). Each attempt at a stage is a job of its own, whose fencing token starts where the last
// attempt's ended, so a runner that lost an attempt can never write to the next.
import {
  abandonStageJob,
  queueStageJob,
  type CommitId,
  type RunFailureReason,
  type StageJob,
  type StageJobResult,
} from '@crewboard/domain';
import {
  assertNever,
  err,
  ok,
  type OrgId,
  type Result,
  type RunId,
  type StageJobId,
} from '@crewboard/kernel';
import { ticketNotFound, type TicketNotFound } from '../tickets/ports.ts';
import { inUseCaseSpan } from '../tracing.ts';
import { positionOf, ticketMoved, type PipelineDeps, type PipelineTicket } from './move-ticket.ts';
import type { TicketMoved } from './ports.ts';

/** Why an attempt at a stage failed: the run's own reason, or that it never got to report one. */
export type StageFailureReason = RunFailureReason | 'lease_expired' | 'superseded' | 'no_result';

/** What a finished attempt means for the ticket. */
export type StageVerdict =
  /** On to the next stage, from `commit` if the run made one. */
  | { readonly kind: 'passed'; readonly commit: CommitId | null }
  /** QA found something wrong: back to a build stage, with what it found. */
  | { readonly kind: 'returned' }
  | {
      readonly kind: 'failed';
      readonly reason: StageFailureReason;
      /** Whether another attempt could go better. */
      readonly retryable: boolean;
    };

/** Failures another attempt would only repeat: the job, the repository or the pipeline is wrong. */
const permanentFailures: ReadonlySet<StageFailureReason> = new Set([
  'stage_not_runnable',
  'invalid_job',
  'repository_unavailable',
  'repository_too_large',
  'branch_too_large',
]);

function failed(reason: StageFailureReason): StageVerdict {
  return { kind: 'failed', reason, retryable: !permanentFailures.has(reason) };
}

function verdictOfResult(result: StageJobResult, role: 'build' | 'qa'): StageVerdict {
  if (result.outcome === 'succeeded') {
    // A build that changed nothing built nothing, whatever its runner called it.
    return role === 'build' && result.change === null
      ? failed('empty_change')
      : { kind: 'passed', commit: result.change?.commit ?? null };
  }
  const testsFailed = result.reason === 'tests_failed' || result.reason === 'tests_timed_out';
  return role === 'qa' && testsFailed ? { kind: 'returned' } : failed(result.reason);
}

/** What a job means for its ticket; undefined while it is still open. */
export function stageVerdict(job: StageJob, role: 'build' | 'qa'): StageVerdict | undefined {
  switch (job.status) {
    case 'queued':
    case 'leased':
      return undefined;
    case 'completed':
      return job.result === null ? failed('no_result') : verdictOfResult(job.result, role);
    case 'abandoned':
      return failed(job.reason);
    default:
      return assertNever(job);
  }
}

/** What a job that sent the work back found, for the next build's agent: untrusted text. */
export function stageNotes(job: StageJob): string | null {
  if (job.status !== 'completed' || job.result?.outcome !== 'failed') {
    return null;
  }
  const { message, test } = job.result;
  const output = test === null || test.status === 'not_configured' ? '' : test.outputTail.trim();
  return output === '' ? message : `${message}\n\n${output}`;
}

/** An attempt waits for a new job, or the stage was already decided by one. */
export type StartedAttempt =
  | { readonly kind: 'queued'; readonly jobId: StageJobId }
  | {
      readonly kind: 'decided';
      readonly jobId: StageJobId;
      readonly verdict: Exclude<StageVerdict, { readonly kind: 'failed' }>;
    };

/** The attempt a job is queued for, and the work it starts from. */
export interface AttemptInput extends PipelineTicket {
  readonly orgId: OrgId;
  readonly runId: RunId;
  readonly stage: string;
  readonly role: 'build' | 'qa';
  /** Where the work stands, and the run whose branch holds it; null when `main` does. */
  readonly base: { readonly commit: CommitId; readonly runId: RunId | null };
  readonly taskToken: Uint8Array;
}

/**
 * Queues a job for the next attempt at a stage, which the attempt named by `taskToken` waits for.
 * An earlier attempt's job that is still open is abandoned first: whoever waited for it has given
 * up. If an earlier attempt already decided the stage, such as one whose result was committed
 * just as its wait timed out, its verdict stands and no job is queued. `notesOf` reads what the
 * job's agent is told of why the work came back.
 */
export async function startAttempt(
  deps: PipelineDeps,
  input: AttemptInput,
  notesOf: () => Promise<string | null>,
): Promise<Result<StartedAttempt, TicketNotFound | TicketMoved>> {
  const { projectId, ticketId, runId, stage, role, traceId } = input;
  const ticket = await deps.store.lockTicket(projectId, ticketId);
  if (ticket === undefined) {
    return err(ticketNotFound);
  }
  if (positionOf(ticket).runId !== runId) {
    return err(ticketMoved(ticket));
  }
  let previous = await deps.store.lockLatestJob(runId, stage);
  if (previous?.status === 'queued' || previous?.status === 'leased') {
    const abandoned = abandonStageJob(previous, deps.clock, 'superseded');
    await deps.store.saveAbandoned(abandoned.job, abandoned.event, traceId);
    previous = abandoned.job;
  } else if (previous !== undefined) {
    const verdict = stageVerdict(previous, role);
    if (verdict !== undefined && verdict.kind !== 'failed') {
      return ok({ kind: 'decided', jobId: previous.id, verdict });
    }
  }
  const { job, event } = queueStageJob(
    deps,
    {
      orgId: input.orgId,
      projectId,
      ticketId,
      runId,
      stage,
      baseCommit: input.base.commit,
      baseRunId: input.base.runId,
    },
    previous,
  );
  await deps.store.queueJob(
    job,
    event,
    { notes: await notesOf(), taskToken: input.taskToken },
    traceId,
  );
  return ok({ kind: 'queued', jobId: job.id });
}

/** Queues a job for the next attempt at a stage, with what the job that sent the work back found. */
export function startStageAttempt(
  deps: PipelineDeps,
  input: AttemptInput & {
    /** The job that sent the work back, whose findings the agent is given. */
    readonly returnedBy: StageJobId | null;
  },
): Promise<Result<StartedAttempt, TicketNotFound | TicketMoved>> {
  return inUseCaseSpan(deps.tracer, 'startStageAttempt', () =>
    startAttempt(deps, input, async () => {
      const job =
        input.returnedBy === null ? undefined : await deps.store.findJob(input.returnedBy);
      return job === undefined ? null : stageNotes(job);
    }),
  );
}
