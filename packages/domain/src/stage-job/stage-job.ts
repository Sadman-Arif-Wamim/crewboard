import {
  assertNever,
  err,
  ok,
  type Clock,
  type IdGenerator,
  type OrgId,
  type ProjectId,
  type Result,
  type RunId,
  type RunnerId,
  type StageJobId,
  type TicketId,
} from '@crewboard/kernel';
import type { LeaseExpired, StaleLease } from '../lease/errors.ts';
import {
  checkRunnerWrite,
  grantLease,
  renewLease,
  type AvailableLease,
  type FencingToken,
  type HeldLease,
  type LeaseClaim,
  type LeaseDurationMs,
} from '../lease/lease.ts';
import type { CommitId } from '../project/repository.ts';
import type { StageJobNotClaimable, StageJobNotFound } from './errors.ts';
import type { StageJobResult } from './run-result.ts';

/** How a runner finished a stage job. */
export const stageJobOutcomes = ['succeeded', 'failed'] as const;
export type StageJobOutcome = (typeof stageJobOutcomes)[number];

/**
 * Why a runner gave a stage job back unfinished: it is shutting down, or something failed in the
 * runner itself rather than in the work. Either way the job is queued again for any runner.
 */
export const stageJobReleaseReasons = ['shutdown', 'runner_error'] as const;
export type StageJobReleaseReason = (typeof stageJobReleaseReasons)[number];

/** The work a stage job stands for: one attempt at one stage of a ticket's pipeline run. */
export interface StageJobWork {
  readonly id: StageJobId;
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly runId: RunId;
  /** The stage's name in the pipeline file (pipeline-spec), such as `build`. */
  readonly stage: string;
  /** 1 for the first attempt; each retry is a new job with the next number. */
  readonly attempt: number;
  /**
   * The commit on the project's `main` the job starts from, set when the job is created. The
   * runner checks it out on the run's branch (ADR 0028).
   */
  readonly baseCommit: CommitId;
  readonly queuedAtEpochMs: number;
}

/**
 * Waiting for a runner. Its lease holds the last fencing token granted, or the token the job
 * started from: a retry's job starts above its previous attempt's (ADR 0027).
 */
export interface QueuedStageJob extends StageJobWork {
  readonly status: 'queued';
  readonly lease: AvailableLease;
}

/**
 * A runner holds the job's lease. Once the lease runs out by the server's clock, the job can be
 * claimed again: expiry is judged when it matters, never stored.
 */
export interface LeasedStageJob extends StageJobWork {
  readonly status: 'leased';
  readonly lease: HeldLease;
}

/** A runner finished the job. Its lease keeps the last token, so no older write gets through. */
export interface CompletedStageJob extends StageJobWork {
  readonly status: 'completed';
  readonly lease: AvailableLease;
  /** Always the result's outcome, kept apart for jobs completed before results were recorded. */
  readonly outcome: StageJobOutcome;
  /** What the run produced; null only for a job completed before runners reported results. */
  readonly result: StageJobResult | null;
  readonly completedBy: RunnerId;
  readonly completedAtEpochMs: number;
}

export type StageJob = QueuedStageJob | LeasedStageJob | CompletedStageJob;

/** The IDs every stage job event carries: which runner worked on which ticket's stage. */
export interface StageJobEventPayload {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly runId: RunId;
  readonly jobId: StageJobId;
  readonly stage: string;
  readonly attempt: number;
  readonly runnerId: RunnerId;
  readonly fencingToken: FencingToken;
}

/** Recorded when a runner claims a stage job, once per lease granted. */
export interface StageJobClaimed {
  readonly type: 'StageJobClaimed';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: StageJobEventPayload;
}

/** Recorded when a runner gives a stage job back unfinished. */
export interface StageJobReleased {
  readonly type: 'StageJobReleased';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: StageJobEventPayload & { readonly reason: StageJobReleaseReason };
}

/** Recorded when a runner finishes a stage job. */
export interface StageJobCompleted {
  readonly type: 'StageJobCompleted';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: StageJobEventPayload & { readonly outcome: StageJobOutcome };
}

/** A stage job after a decision, and the event that records it. */
export interface StageJobDecision<Job extends StageJob, Event> {
  readonly job: Job;
  readonly event: Event;
}

function eventPayload(job: StageJobWork, lease: HeldLease): StageJobEventPayload {
  return {
    orgId: job.orgId,
    projectId: job.projectId,
    ticketId: job.ticketId,
    runId: job.runId,
    jobId: job.id,
    stage: job.stage,
    attempt: job.attempt,
    runnerId: lease.holder,
    fencingToken: lease.fencingToken,
  };
}

/** Whether a runner may claim the job now: it is queued, or its lease ran out. */
export function isClaimable(job: StageJob, clock: Clock): boolean {
  switch (job.status) {
    case 'queued':
      return true;
    case 'leased':
      return clock.nowEpochMs() >= job.lease.expiresAtEpochMs;
    case 'completed':
      return false;
    default:
      return assertNever(job);
  }
}

/** Grants the job to `runner` with its next fencing token, for `durationMs`. */
export function claimStageJob(
  job: StageJob,
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
  input: { readonly runner: RunnerId; readonly durationMs: LeaseDurationMs },
): Result<StageJobDecision<LeasedStageJob, StageJobClaimed>, StageJobNotClaimable> {
  const notClaimable: StageJobNotClaimable = {
    code: 'StageJobNotClaimable',
    message: 'The stage job is finished, or another runner’s lease on it has not run out.',
  };
  if (job.status === 'completed') {
    return err(notClaimable);
  }
  const lease = grantLease(job.lease, deps, { holder: input.runner, durationMs: input.durationMs });
  if (!lease.ok) {
    return err(notClaimable);
  }
  return ok({
    job: { ...job, status: 'leased', lease: lease.value },
    event: {
      type: 'StageJobClaimed',
      version: 1,
      occurredAtEpochMs: deps.clock.nowEpochMs(),
      payload: eventPayload(job, lease.value),
    },
  });
}

const notFound: StageJobNotFound = {
  code: 'StageJobNotFound',
  message: 'The organization has no stage job with this ID.',
};

/**
 * Checks a runner's write on the job: the shared guard every fenced write goes through. Only the
 * current holder, with the current token, before its lease runs out, gets the leased job back.
 */
export function checkStageJobWrite(
  job: StageJob | undefined,
  clock: Clock,
  claim: LeaseClaim,
): Result<LeasedStageJob, StageJobNotFound | StaleLease | LeaseExpired> {
  if (job === undefined) {
    return err(notFound);
  }
  const held = checkRunnerWrite(job.lease, clock, claim);
  if (!held.ok) {
    return held;
  }
  // checkRunnerWrite accepts only a held lease, which only a leased job has.
  if (job.status !== 'leased') {
    throw new Error('A stage job that is not leased passed the lease check.');
  }
  return ok(job);
}

/** Moves the holder's lease expiry to `durationMs` from now. Not recorded as an event. */
export function renewStageJobLease(
  job: StageJob | undefined,
  clock: Clock,
  input: LeaseClaim & { readonly durationMs: LeaseDurationMs },
): Result<LeasedStageJob, StageJobNotFound | StaleLease | LeaseExpired> {
  const leased = checkStageJobWrite(job, clock, input);
  if (!leased.ok) {
    return leased;
  }
  const renewed = renewLease(leased.value.lease, clock, input);
  if (!renewed.ok) {
    return renewed;
  }
  return ok({ ...leased.value, lease: renewed.value });
}

/** Queues the job again for any runner, keeping its token, so the next claim goes above it. */
export function releaseStageJob(
  job: StageJob | undefined,
  clock: Clock,
  input: LeaseClaim & { readonly reason: StageJobReleaseReason },
): Result<
  StageJobDecision<QueuedStageJob, StageJobReleased>,
  StageJobNotFound | StaleLease | LeaseExpired
> {
  const leased = checkStageJobWrite(job, clock, input);
  if (!leased.ok) {
    return leased;
  }
  const { lease, ...work } = leased.value;
  return ok({
    job: {
      ...work,
      status: 'queued',
      lease: { status: 'available', fencingToken: lease.fencingToken },
    },
    event: {
      type: 'StageJobReleased',
      version: 1,
      occurredAtEpochMs: clock.nowEpochMs(),
      payload: { ...eventPayload(work, lease), reason: input.reason },
    },
  });
}

/** Finishes the job with the runner's result, whose outcome becomes the job's. */
export function completeStageJob(
  job: StageJob | undefined,
  clock: Clock,
  input: LeaseClaim & { readonly result: StageJobResult },
): Result<
  StageJobDecision<CompletedStageJob, StageJobCompleted>,
  StageJobNotFound | StaleLease | LeaseExpired
> {
  const leased = checkStageJobWrite(job, clock, input);
  if (!leased.ok) {
    return leased;
  }
  const { lease, ...work } = leased.value;
  const nowEpochMs = clock.nowEpochMs();
  return ok({
    job: {
      ...work,
      status: 'completed',
      lease: { status: 'available', fencingToken: lease.fencingToken },
      outcome: input.result.outcome,
      result: input.result,
      completedBy: lease.holder,
      completedAtEpochMs: nowEpochMs,
    },
    event: {
      type: 'StageJobCompleted',
      version: 1,
      occurredAtEpochMs: nowEpochMs,
      payload: { ...eventPayload(work, lease), outcome: input.result.outcome },
    },
  });
}
