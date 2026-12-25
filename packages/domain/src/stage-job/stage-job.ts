import {
  err,
  ok,
  type BriefId,
  type Clock,
  type IdGenerator,
  type OrgId,
  type ProjectId,
  type Result,
  type RunId,
  type RunnerId,
  StageJobId,
  type TicketId,
} from '@crewboard/kernel';
import { currentContract } from '@crewboard/role-contracts';
import type { AgentRole } from '../agent-profile/agent-profile.ts';
import { defaultRoleLimits, type RunLimits } from '../agent-profile/role-limits.ts';
import type { EngineName } from '../engine/engine.ts';
import type { LeaseExpired, StaleLease } from '../lease/errors.ts';
import {
  checkRunnerWrite,
  grantLease,
  renewLease,
  unleasedStage,
  type AvailableLease,
  type FencingToken,
  type HeldLease,
  type LeaseClaim,
  type LeaseDurationMs,
} from '../lease/lease.ts';
import type { CommitId } from '../project/repository.ts';
import type { StageJobNotClaimable, StageJobNotFound } from './errors.ts';
import { takeBackAtEpochMs } from './run-clock.ts';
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

/**
 * Why a stage job ended without a result: its runner stopped renewing the lease, or the pipeline
 * moved on without it, such as after the stage's timeout. Either way nobody can claim it or write
 * to it again; a retry is a new job (ADR 0032).
 */
export const stageJobAbandonReasons = ['lease_expired', 'superseded'] as const;
export type StageJobAbandonReason = (typeof stageJobAbandonReasons)[number];

/**
 * Whom a stage job works for: a stage of a ticket's pipeline, or the planner of a brief, which
 * turns it into a plan (ADR 0037). Both go through the same queue, leases and runners.
 */
export type StageJobSubject =
  | { readonly kind: 'ticket'; readonly ticketId: TicketId }
  | { readonly kind: 'brief'; readonly briefId: BriefId };

/** The work a stage job stands for: one attempt at one stage of a ticket's or a brief's run. */
export interface StageJobWork {
  readonly id: StageJobId;
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly subject: StageJobSubject;
  readonly runId: RunId;
  /** The stage's name in the pipeline file (pipeline-spec), such as `build`. */
  readonly stage: string;
  /** What it needs an agent for: the organization's profile says which engines may (ADR 0043). */
  readonly role: AgentRole;
  /** 1 for the first attempt; each retry is a new job with the next number. */
  readonly attempt: number;
  /**
   * The commit the job starts from, set when the job is created. The runner checks it out on the
   * run's branch (ADR 0028).
   */
  readonly baseCommit: CommitId;
  /**
   * The run of the same ticket whose branch holds `baseCommit`, such as the build a QA job checks
   * (ADR 0033); null when the commit is on the project's `main`, as it always is for a brief.
   */
  readonly baseRunId: RunId | null;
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
 * A runner holds the job's lease. Once the lease runs out by the server's clock, the runner's
 * writes are refused, and the next claim in the organization abandons the job (ADR 0032).
 */
export interface LeasedStageJob extends StageJobWork {
  readonly status: 'leased';
  readonly lease: HeldLease;
  /** The engine the claim chose; null only for a claim made before engines were recorded. */
  readonly engine: EngineName | null;
  /**
   * The version of its role's contract the claim gave it (ADR 0044); null only for a claim made
   * before versions were recorded.
   */
  readonly contractVersion: number | null;
  /** What the run may use (ADR 0049); null only for a claim made before limits were recorded. */
  readonly limits: RunLimits | null;
  /** No renewal moves the lease past this time (ADR 0050); null only for a claim made before it. */
  readonly takeBackAtEpochMs: number | null;
}

/** A runner finished the job. Its lease keeps the last token, so no older write gets through. */
export interface CompletedStageJob extends StageJobWork {
  readonly status: 'completed';
  readonly lease: AvailableLease;
  /** The engine that ran it; null only for a job claimed before engines were recorded. */
  readonly engine: EngineName | null;
  /** The contract version it ran with; null only for a job claimed before that was recorded. */
  readonly contractVersion: number | null;
  /** Always the result's outcome, kept apart for jobs completed before results were recorded. */
  readonly outcome: StageJobOutcome;
  /** What the run produced; null only for a job completed before runners reported results. */
  readonly result: StageJobResult | null;
  readonly completedBy: RunnerId;
  readonly completedAtEpochMs: number;
}

/** Ended without a result. Its lease keeps the last token, for the next attempt to start from. */
export interface AbandonedStageJob extends StageJobWork {
  readonly status: 'abandoned';
  readonly lease: AvailableLease;
  /** The engine its last claim chose; null if no runner held it. */
  readonly engine: EngineName | null;
  /** The contract version of its last claim; null if no runner held it. */
  readonly contractVersion: number | null;
  readonly reason: StageJobAbandonReason;
  readonly abandonedAtEpochMs: number;
}

/** A stage job that has not ended. */
export type OpenStageJob = QueuedStageJob | LeasedStageJob;

export type StageJob = OpenStageJob | CompletedStageJob | AbandonedStageJob;

/** The IDs that say which attempt at which ticket's or brief's stage an event is about. */
export interface StageAttemptPayload {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly subject: StageJobSubject;
  readonly runId: RunId;
  readonly jobId: StageJobId;
  readonly stage: string;
  readonly attempt: number;
}

/** The IDs every event a runner causes carries: which runner worked on which stage. */
export interface StageJobEventPayload extends StageAttemptPayload {
  readonly runnerId: RunnerId;
  readonly fencingToken: FencingToken;
}

/** Recorded when the pipeline queues a job for a stage's attempt. */
export interface StageJobQueued {
  readonly type: 'StageJobQueued';
  readonly version: 2;
  readonly occurredAtEpochMs: number;
  readonly payload: StageAttemptPayload;
}

/** Recorded when a job ends without a result, with the last fencing token granted for it. */
export interface StageJobAbandoned {
  readonly type: 'StageJobAbandoned';
  readonly version: 2;
  readonly occurredAtEpochMs: number;
  readonly payload: StageAttemptPayload & {
    readonly fencingToken: FencingToken;
    readonly reason: StageJobAbandonReason;
  };
}

/** Recorded when a runner claims a stage job, once per lease granted. */
export interface StageJobClaimed {
  readonly type: 'StageJobClaimed';
  readonly version: 3;
  readonly occurredAtEpochMs: number;
  readonly payload: StageJobEventPayload & { readonly engine: EngineName };
}

/** Recorded when a runner gives a stage job back unfinished. */
export interface StageJobReleased {
  readonly type: 'StageJobReleased';
  readonly version: 2;
  readonly occurredAtEpochMs: number;
  readonly payload: StageJobEventPayload & { readonly reason: StageJobReleaseReason };
}

/** Recorded when a runner finishes a stage job. */
export interface StageJobCompleted {
  readonly type: 'StageJobCompleted';
  readonly version: 2;
  readonly occurredAtEpochMs: number;
  readonly payload: StageJobEventPayload & { readonly outcome: StageJobOutcome };
}

/** A stage job after a decision, and the event that records it. */
export interface StageJobDecision<Job extends StageJob, Event> {
  readonly job: Job;
  readonly event: Event;
}

function workOf(job: StageJobWork): StageJobWork {
  return {
    id: job.id,
    orgId: job.orgId,
    projectId: job.projectId,
    subject: job.subject,
    runId: job.runId,
    stage: job.stage,
    role: job.role,
    attempt: job.attempt,
    baseCommit: job.baseCommit,
    baseRunId: job.baseRunId,
    queuedAtEpochMs: job.queuedAtEpochMs,
  };
}

function attemptPayload(job: StageJobWork): StageAttemptPayload {
  return {
    orgId: job.orgId,
    projectId: job.projectId,
    subject: job.subject,
    runId: job.runId,
    jobId: job.id,
    stage: job.stage,
    attempt: job.attempt,
  };
}

function eventPayload(job: StageJobWork, lease: HeldLease): StageJobEventPayload {
  return { ...attemptPayload(job), runnerId: lease.holder, fencingToken: lease.fencingToken };
}

/**
 * Queues a new job for the next attempt at a stage. `previous` is the stage's last job in the same
 * run, if it had one, which must have ended: the new job starts from its fencing token, so every
 * grant on the new job is above every grant on the old one (ADR 0027).
 */
export function queueStageJob(
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
  work: Omit<StageJobWork, 'id' | 'attempt' | 'queuedAtEpochMs'>,
  previous: CompletedStageJob | AbandonedStageJob | undefined,
): StageJobDecision<QueuedStageJob, StageJobQueued> {
  const nowEpochMs = deps.clock.nowEpochMs();
  const job: QueuedStageJob = {
    ...work,
    id: StageJobId.generate(deps.ids),
    attempt: (previous?.attempt ?? 0) + 1,
    queuedAtEpochMs: nowEpochMs,
    status: 'queued',
    lease: previous?.lease ?? unleasedStage(),
  };
  return {
    job,
    event: {
      type: 'StageJobQueued',
      version: 2,
      occurredAtEpochMs: nowEpochMs,
      payload: attemptPayload(job),
    },
  };
}

/**
 * The ticket a job works for. Only for a job its caller knows to be a ticket's, such as one its
 * ticket's pipeline queued: a brief's job here is a fault.
 */
export function ticketIdOf(job: { readonly subject: StageJobSubject }): TicketId {
  if (job.subject.kind !== 'ticket') {
    throw new Error('A brief’s stage job was taken for a ticket’s.');
  }
  return job.subject.ticketId;
}

/** Whether the job's runner let its lease run out: the job can only be abandoned now. */
export function isOverdue(job: StageJob, clock: Clock): job is LeasedStageJob {
  return job.status === 'leased' && clock.nowEpochMs() >= job.lease.expiresAtEpochMs;
}

/**
 * Ends an open job without a result. No runner holds a lease on it afterwards, so a write from one
 * that still thinks it does is refused with `StaleLease`.
 */
export function abandonStageJob(
  job: OpenStageJob,
  clock: Clock,
  reason: StageJobAbandonReason,
): StageJobDecision<AbandonedStageJob, StageJobAbandoned> {
  const { lease, ...work } = job;
  const engine = job.status === 'leased' ? job.engine : null;
  const contractVersion = job.status === 'leased' ? job.contractVersion : null;
  const nowEpochMs = clock.nowEpochMs();
  return {
    job: {
      ...work,
      status: 'abandoned',
      lease: { status: 'available', fencingToken: lease.fencingToken },
      engine,
      contractVersion,
      reason,
      abandonedAtEpochMs: nowEpochMs,
    },
    event: {
      type: 'StageJobAbandoned',
      version: 2,
      occurredAtEpochMs: nowEpochMs,
      payload: { ...attemptPayload(job), fencingToken: lease.fencingToken, reason },
    },
  };
}

/**
 * Grants a queued job to `runner`, to run with `engine` under its role's current contract and within
 * `limits`, with its next token, for `durationMs`.
 */
export function claimStageJob(
  job: StageJob,
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
  input: {
    readonly runner: RunnerId;
    readonly engine: EngineName;
    /** What the run may use: its role's default limits unless given. */
    readonly limits?: RunLimits;
    /** The most time the runner's settings allow a run beside its agent's turn, if it says so. */
    readonly besideTurnMs?: number;
    readonly durationMs: LeaseDurationMs;
  },
): Result<StageJobDecision<LeasedStageJob, StageJobClaimed>, StageJobNotClaimable> {
  if (job.status !== 'queued') {
    return err({
      code: 'StageJobNotClaimable',
      message: 'The stage job is not waiting for a runner.',
    });
  }
  const lease = grantLease(job.lease, deps, { holder: input.runner, durationMs: input.durationMs });
  if (!lease.ok) {
    throw new Error('A queued stage job has a lease that someone holds.');
  }
  const limits = input.limits ?? defaultRoleLimits[job.role];
  return ok({
    job: {
      ...job,
      status: 'leased',
      lease: lease.value,
      engine: input.engine,
      contractVersion: currentContract(job.role).version,
      limits,
      takeBackAtEpochMs: takeBackAtEpochMs(deps.clock.nowEpochMs(), limits, input.besideTurnMs),
    },
    event: {
      type: 'StageJobClaimed',
      version: 3,
      occurredAtEpochMs: deps.clock.nowEpochMs(),
      payload: { ...eventPayload(job, lease.value), engine: input.engine },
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

/**
 * Moves the holder's lease expiry to `durationMs` from now, but never past the time the server takes
 * the job back: a runner that hangs and still renews would keep it otherwise. Records no event.
 */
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
  const { takeBackAtEpochMs: takeBackAt } = leased.value;
  const expiresAtEpochMs = Math.min(
    renewed.value.expiresAtEpochMs,
    takeBackAt ?? Number.POSITIVE_INFINITY,
  );
  return ok({ ...leased.value, lease: { ...renewed.value, expiresAtEpochMs } });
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
  const { lease } = leased.value;
  // Without the engine and contract version: the next claim chooses its own.
  const work: StageJobWork = workOf(leased.value);
  return ok({
    job: {
      ...work,
      status: 'queued',
      lease: { status: 'available', fencingToken: lease.fencingToken },
    },
    event: {
      type: 'StageJobReleased',
      version: 2,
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
      version: 2,
      occurredAtEpochMs: nowEpochMs,
      payload: { ...eventPayload(work, lease), outcome: input.result.outcome },
    },
  });
}
