import {
  checkStageJobWrite,
  claimStageJob,
  completeStageJob,
  releaseStageJob,
  renewStageJobLease,
  type LeaseClaim,
  type LeaseDurationMs,
  type LeaseExpired,
  type LeasedStageJob,
  type StageJobNotFound,
  type StageJobOutcome,
  type StageJobReleaseReason,
  type StaleLease,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type Clock,
  type IdGenerator,
  type OrgId,
  type Result,
  type RunnerId,
  type StageJobId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { StageJobReader, StageJobStore } from './ports.ts';

export interface StageJobDeps {
  readonly clock: Clock;
  readonly store: StageJobStore;
  readonly tracer: Tracer;
}

/** Why a fenced write on a stage job was refused. */
export type FencedWriteFailure = StageJobNotFound | StaleLease | LeaseExpired;

/** A runner's write on a job it holds: which job, and the lease it presents. */
export interface FencedWrite {
  readonly jobId: StageJobId;
  readonly claim: LeaseClaim;
}

/**
 * The shared guard every fenced write goes through (ADR 0008): locks the job, checks that the
 * claim is the current, unexpired lease, and only then runs `write` on the leased job. A refused
 * claim changes nothing.
 */
export async function withFencedJob<T>(
  deps: StageJobDeps,
  input: FencedWrite,
  write: (job: LeasedStageJob) => Promise<Result<T, FencedWriteFailure>>,
): Promise<Result<T, FencedWriteFailure>> {
  const job = await deps.store.lock(input.jobId);
  const leased = checkStageJobWrite(job, deps.clock, input.claim);
  return leased.ok ? write(leased.value) : leased;
}

/**
 * Checks that the runner still holds the job, before the server hands it the job's repository
 * (ADR 0028). The same check as a fenced write, on the job as it is now; nothing is written.
 */
export function checkRepositoryFetch(
  deps: { readonly clock: Clock; readonly reader: StageJobReader; readonly tracer: Tracer },
  input: FencedWrite & { readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<LeasedStageJob, FencedWriteFailure>> {
  return inUseCaseSpan(deps.tracer, 'checkRepositoryFetch', async () =>
    checkStageJobWrite(
      await deps.reader.findJob(input.orgId, input.jobId, signal),
      deps.clock,
      input.claim,
    ),
  );
}

/** What a claim got: a job and its lease, or nothing to do. */
export type ClaimedJob =
  | { readonly kind: 'claimed'; readonly job: LeasedStageJob; readonly eventSeq: number }
  | { readonly kind: 'none' };

/** Grants the organization's oldest claimable job to the runner, for the configured duration. */
export function claimNextJob(
  deps: StageJobDeps & { readonly ids: IdGenerator; readonly leaseDurationMs: LeaseDurationMs },
  input: { readonly runnerId: RunnerId; readonly traceId: string },
): Promise<ClaimedJob> {
  return inUseCaseSpan(deps.tracer, 'claimNextJob', async () => {
    const job = await deps.store.lockNextClaimable(deps.clock.nowEpochMs());
    if (job === undefined) {
      return { kind: 'none' };
    }
    const claim = claimStageJob(job, deps, {
      runner: input.runnerId,
      durationMs: deps.leaseDurationMs,
    });
    if (!claim.ok) {
      throw new Error('The store offered a stage job that cannot be claimed.');
    }
    const { eventSeq } = await deps.store.saveClaim(
      claim.value.job,
      job.lease.fencingToken,
      claim.value.event,
      input.traceId,
    );
    return { kind: 'claimed', job: claim.value.job, eventSeq };
  });
}

/** Extends the runner's lease to the configured duration from now. Records no event. */
export function renewJobLease(
  deps: StageJobDeps & { readonly leaseDurationMs: LeaseDurationMs },
  input: FencedWrite,
): Promise<Result<LeasedStageJob, FencedWriteFailure>> {
  return inUseCaseSpan(deps.tracer, 'renewJobLease', () =>
    withFencedJob(deps, input, async (job) => {
      const renewed = renewStageJobLease(job, deps.clock, {
        ...input.claim,
        durationMs: deps.leaseDurationMs,
      });
      if (!renewed.ok) {
        return renewed;
      }
      await deps.store.saveRenewal(renewed.value, input.claim, deps.clock.nowEpochMs());
      return ok(renewed.value);
    }),
  );
}

/** Gives the job back to the queue, unfinished, for the reason the runner gives. */
export function releaseJob(
  deps: StageJobDeps,
  input: FencedWrite & { readonly reason: StageJobReleaseReason; readonly traceId: string },
): Promise<Result<{ readonly eventSeq: number }, FencedWriteFailure>> {
  return inUseCaseSpan(deps.tracer, 'releaseJob', () =>
    withFencedJob(deps, input, async (job) => {
      const released = releaseStageJob(job, deps.clock, { ...input.claim, reason: input.reason });
      if (!released.ok) {
        return released;
      }
      return ok(
        await deps.store.saveRelease(
          released.value.job,
          input.claim,
          deps.clock.nowEpochMs(),
          released.value.event,
          input.traceId,
        ),
      );
    }),
  );
}

/** Finishes the job with the runner's outcome. */
export function completeJob(
  deps: StageJobDeps,
  input: FencedWrite & { readonly outcome: StageJobOutcome; readonly traceId: string },
): Promise<Result<{ readonly eventSeq: number }, FencedWriteFailure>> {
  return inUseCaseSpan(deps.tracer, 'completeJob', () =>
    withFencedJob(deps, input, async (job) => {
      const completed = completeStageJob(job, deps.clock, {
        ...input.claim,
        outcome: input.outcome,
      });
      if (!completed.ok) {
        return completed;
      }
      return ok(
        await deps.store.saveCompletion(
          completed.value.job,
          input.claim,
          deps.clock.nowEpochMs(),
          completed.value.event,
          input.traceId,
        ),
      );
    }),
  );
}

/** The refusal for a job ID that does not even parse: the same answer as for an unknown one. */
export function unknownJob(): Result<never, StageJobNotFound> {
  return err({
    code: 'StageJobNotFound',
    message: 'The organization has no stage job with this ID.',
  });
}
