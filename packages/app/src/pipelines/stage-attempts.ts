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
  type ReviewId,
  type RunId,
  type StageJobId,
} from '@crewboard/kernel';
import { reviewNotes } from '../reviews/reviews.ts';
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
// Not `engine_unavailable`: another runner may have an engine that works, and the one that failed
// stops offering it (ADR 0043).

function failed(reason: StageFailureReason): StageVerdict {
  return { kind: 'failed', reason, retryable: !permanentFailures.has(reason) };
}

/**
 * What a job's run is for: building a ticket's work, checking it, or planning a brief (ADR 0037),
 * whose run changes no code and passes once it has proposed a plan.
 */
export type StageRole = 'build' | 'qa' | 'plan';

/** What QA's run can find wrong with the work, rather than with the run itself. */
const workFailures: ReadonlySet<RunFailureReason> = new Set([
  'tests_failed',
  'tests_timed_out',
  'setup_failed_on_change',
]);

function verdictOfResult(result: StageJobResult, role: StageRole): StageVerdict {
  if (result.outcome === 'succeeded') {
    // A build that changed nothing built nothing, whatever its runner called it.
    return role === 'build' && result.change === null
      ? failed('empty_change')
      : { kind: 'passed', commit: result.change?.commit ?? null };
  }
  return role === 'qa' && workFailures.has(result.reason)
    ? { kind: 'returned' }
    : failed(result.reason);
}

/** What a job means for its ticket or brief; undefined while it is still open. */
export function stageVerdict(job: StageJob, role: StageRole): StageVerdict | undefined {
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
  const { message, setup, test } = job.result;
  // At most one of the two has output: no test runs after a setup that failed.
  const printed =
    setup !== undefined && setup.status !== 'passed'
      ? setup.outputTail
      : test === null || test.status === 'not_configured'
        ? ''
        : test.outputTail;
  const output = printed.trim();
  return output === '' ? message : `${message}\n\n${output}`;
}

/** The most characters a job's notes may hold: what their column takes. */
export const maxStageNotesLength = 20_000;
const lastAttemptHeading = 'The last attempt at this build failed, and its changes were discarded:';
const cutMark = '\n[cut]\n';

/**
 * Failures the next attempt can learn from. The rest say how the agent or its runner broke down,
 * which is nothing to do with the work.
 */
const tellingFailures: ReadonlySet<StageFailureReason> = new Set([
  'tests_failed',
  'tests_timed_out',
  // Not `setup_failed`: that was on files the run had not changed.
  'setup_failed_on_change',
  'empty_change',
  'secret_in_change',
  'agent_failed',
  // So the next agent knows to do less, or to do it in fewer steps.
  'time_limit_reached',
  'step_limit_reached',
  'output_limit_reached',
]);

/** `text` in at most `max` characters: its start, which says what it is, and more of its end. */
function shortened(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const kept = max - cutMark.length;
  const start = Math.floor(kept / 3);
  return `${text.slice(0, start)}${cutMark}${text.slice(start - kept)}`;
}

/**
 * What a build's agent is told: why the work came back to it, if it did, and why the last attempt
 * at this build failed, if one did. The second is added and never replaces the first. When both
 * are too long together, each keeps at least half of the room. All of it is untrusted text.
 */
export function buildNotes(sentBack: string | null, previous: StageJob | undefined): string | null {
  const reason =
    previous?.status === 'completed' && previous.result?.outcome === 'failed'
      ? previous.result.reason
      : undefined;
  const failure =
    previous === undefined || reason === undefined || !tellingFailures.has(reason)
      ? null
      : stageNotes(previous);
  if (failure === null) {
    return sentBack === null ? null : shortened(sentBack, maxStageNotesLength);
  }
  const last = `${lastAttemptHeading}\n\n${failure}`;
  if (sentBack === null) {
    return shortened(last, maxStageNotesLength);
  }
  const room = maxStageNotesLength - 2;
  const half = room / 2;
  const first = shortened(sentBack, Math.max(half, room - last.length));
  return `${first}\n\n${shortened(last, room - first.length)}`;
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
 * job's agent is told of why the work came back; a build is also told why its last attempt failed.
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
      subject: { kind: 'ticket', ticketId },
      runId,
      stage,
      role: role === 'qa' ? 'qa' : 'builder',
      baseCommit: input.base.commit,
      baseRunId: input.base.runId,
    },
    previous,
  );
  const sentBack = await notesOf();
  const notes = role === 'build' ? buildNotes(sentBack, previous) : sentBack;
  await deps.store.queueJob(job, event, { notes, taskToken: input.taskToken }, traceId);
  return ok({ kind: 'queued', jobId: job.id });
}

/** What sent the work back to a build: a check's findings, or a person's request for changes. */
export type SentBack =
  | { readonly kind: 'job'; readonly jobId: StageJobId }
  | { readonly kind: 'review'; readonly reviewId: ReviewId };

const correctionsHeading =
  'A check of this work corrected it, and then its setup or its tests failed. Its corrections were discarded:';

/**
 * What a check that failed says to the build it goes back to. That build starts from the work as it
 * was before the check, so it is told when what failed was the check's own corrections.
 */
export function checkNotes(job: StageJob): string | null {
  const notes = stageNotes(job);
  const corrected =
    job.status === 'completed' && job.result?.outcome === 'failed' && job.result.change !== null;
  return notes !== null && corrected ? `${correctionsHeading}\n\n${notes}` : notes;
}

/** What the agent is told of why the work came back. */
async function notesOf(deps: PipelineDeps, sentBack: SentBack | null): Promise<string | null> {
  if (sentBack === null) {
    return null;
  }
  switch (sentBack.kind) {
    case 'job': {
      const job = await deps.store.findJob(sentBack.jobId);
      return job === undefined ? null : checkNotes(job);
    }
    case 'review': {
      const review = await deps.store.lockReview(sentBack.reviewId);
      return review === undefined ? null : reviewNotes(review);
    }
    default:
      return assertNever(sentBack);
  }
}

/**
 * Queues a job for the next attempt at a stage, with what sent the work back: the findings of the
 * job that did, or the comment of the person who asked for changes.
 */
export function startStageAttempt(
  deps: PipelineDeps,
  input: AttemptInput & { readonly returnedBy: SentBack | null },
): Promise<Result<StartedAttempt, TicketNotFound | TicketMoved>> {
  return inUseCaseSpan(deps.tracer, 'startStageAttempt', () =>
    startAttempt(deps, input, () => notesOf(deps, input.returnedBy)),
  );
}
