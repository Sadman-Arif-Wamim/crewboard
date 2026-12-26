import {
  abandonStageJob,
  admitProgress,
  checkStageJobWrite,
  claimableRoles,
  claimStageJob,
  completeStageJob,
  engineFor,
  isOverdue,
  releaseStageJob,
  renewStageJobLease,
  type EngineName,
  type LeaseClaim,
  type LeaseDurationMs,
  type LeaseExpired,
  type LeasedStageJob,
  type PlanNotProposed,
  type ProgressEntry,
  type ProgressLimitReached,
  type RunBranchMissing,
  type RunnerProblem,
  type StageJobNotFound,
  type StageJobResult,
  type StageJobReleaseReason,
  type StaleLease,
  type WrongJobKind,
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
import { contractOf } from '@crewboard/role-contracts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type {
  JobTicket,
  ProgressStore,
  RunBranches,
  RunBranchImport,
  StageJobReader,
  StageJobStore,
} from './ports.ts';

export interface StageJobDeps {
  readonly clock: Clock;
  readonly store: StageJobStore;
  readonly tracer: Tracer;
}

/** Why a fenced write on a stage job was refused. */
export type FencedWriteFailure = StageJobNotFound | StaleLease | LeaseExpired;

const notATicketsJob: WrongJobKind = {
  code: 'WrongJobKind',
  message: 'This job plans a brief; it has no ticket and no run branch.',
};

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
export async function withFencedJob<T, E = FencedWriteFailure>(
  deps: StageJobDeps,
  input: FencedWrite,
  write: (job: LeasedStageJob) => Promise<Result<T, E | FencedWriteFailure>>,
): Promise<Result<T, E | FencedWriteFailure>> {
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

/**
 * The ticket of a job the runner holds, for its agent's prompt. Checked like a fenced write, on
 * the job as it is now, so only the lease's holder reads it; nothing is written.
 */
export function readJobTicket(
  deps: { readonly clock: Clock; readonly reader: StageJobReader; readonly tracer: Tracer },
  input: FencedWrite & { readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<JobTicket, FencedWriteFailure | WrongJobKind>> {
  return inUseCaseSpan(deps.tracer, 'readJobTicket', async () => {
    const found = await deps.reader.findJobWithTicket(input.orgId, input.jobId, signal);
    if (found === undefined) {
      return unknownJob();
    }
    const checked = checkStageJobWrite(found.job, deps.clock, input.claim);
    if (!checked.ok) {
      return checked;
    }
    return found.ticket === undefined ? err(notATicketsJob) : ok(found.ticket);
  });
}

/** What a claim got: a job and its lease, or nothing to do. */
export type ClaimedJob =
  | {
      readonly kind: 'claimed';
      readonly job: LeasedStageJob;
      /** The engine the runner must run it with: the role's first one it has. */
      readonly engine: EngineName;
      /** For a job that checks work: its tests passed on the same commit when it was built. */
      readonly baseTestsPassed: boolean;
      readonly eventSeq: number;
    }
  | { readonly kind: 'none' };

/**
 * Grants the runner the organization's oldest queued job of a role it has an engine for, for the
 * configured duration (ADR 0043). On the way it abandons every job it meets whose lease ran out,
 * whatever engine that needs: its pipeline hears of it from the event and queues a new attempt,
 * above the old one's fencing token (ADR 0032).
 */
export function claimNextJob(
  deps: StageJobDeps & { readonly ids: IdGenerator; readonly leaseDurationMs: LeaseDurationMs },
  input: {
    readonly runnerId: RunnerId;
    /** The engines the runner says it can start now; none while it has a problem. */
    readonly engines: readonly EngineName[];
    /** Whether a setup can download dependencies there; an older runner does not say. */
    readonly downloadsDependencies?: boolean;
    /** What keeps the runner from working. It is then given no job, whatever engines it names. */
    readonly problem?: RunnerProblem;
    /** The most time its settings allow a run beside its agent's turn; a runner may not say. */
    readonly besideTurnMs?: number;
    readonly traceId: string;
  },
): Promise<ClaimedJob> {
  return inUseCaseSpan(deps.tracer, 'claimNextJob', async () => {
    const engines = input.problem === undefined ? input.engines : [];
    await deps.store.recordReport(input.runnerId, {
      engines,
      downloadsDependencies: input.downloadsDependencies ?? null,
      problem: input.problem ?? null,
    });
    const profile = await deps.store.agentProfile();
    const roles = claimableRoles(profile, engines);
    let job = await deps.store.lockNextDue(deps.clock.nowEpochMs(), roles);
    while (job !== undefined && isOverdue(job, deps.clock)) {
      const abandoned = abandonStageJob(job, deps.clock, 'lease_expired');
      await deps.store.saveAbandoned(abandoned.job, abandoned.event, input.traceId);
      job = await deps.store.lockNextDue(deps.clock.nowEpochMs(), roles);
    }
    if (job === undefined) {
      return { kind: 'none' };
    }
    const engine = engineFor(profile, job.role, engines);
    if (engine === undefined) {
      throw new Error('The store offered a stage job of a role the runner cannot fill.');
    }
    const claim = claimStageJob(job, deps, {
      runner: input.runnerId,
      engine,
      limits: profile.limits[job.role],
      ...(input.besideTurnMs === undefined ? {} : { besideTurnMs: input.besideTurnMs }),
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
    const baseTestsPassed = job.role === 'qa' && (await deps.store.testsPassedOnBase(job));
    return { kind: 'claimed', job: claim.value.job, engine, baseTestsPassed, eventSeq };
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

/** Why a completion was refused, beyond the lease. */
export type CompletionFailure =
  FencedWriteFailure | RunBranchMissing | WrongJobKind | PlanNotProposed;

/** Checks a planner's result: no change, and success only once its run proposed a plan. */
async function checkPlannerResult(
  deps: StageJobDeps,
  job: LeasedStageJob,
  result: StageJobResult,
): Promise<Result<undefined, WrongJobKind | PlanNotProposed>> {
  if (result.change !== null) {
    return err({ ...notATicketsJob, message: 'A planner’s run changes no code.' });
  }
  if (result.outcome === 'succeeded' && !(await deps.store.hasProposal(job.id))) {
    return err({
      code: 'PlanNotProposed',
      message: 'The planner’s run proposed no plan, so it did not succeed.',
    });
  }
  return ok(undefined);
}

/**
 * Finishes the job with the runner's result. A result with a commit is accepted only once the
 * run's branch points at that commit, so a job never completes with work the server lacks. A
 * planner's job succeeds only once its run proposed a plan (ADR 0037).
 */
export function completeJob(
  deps: StageJobDeps & { readonly branches: RunBranches },
  input: FencedWrite & { readonly result: StageJobResult; readonly traceId: string },
  signal: CancellationSignal,
): Promise<Result<{ readonly eventSeq: number }, CompletionFailure>> {
  return inUseCaseSpan(deps.tracer, 'completeJob', () =>
    withFencedJob<{ readonly eventSeq: number }, CompletionFailure>(deps, input, async (job) => {
      const { change } = input.result;
      if (contractOf(job.role, job.contractVersion).result === 'plan') {
        const checked = await checkPlannerResult(deps, job, input.result);
        if (!checked.ok) {
          return checked;
        }
      } else if (change !== null && (await deps.branches.tipOf(job, signal)) !== change.commit) {
        return err({
          code: 'RunBranchMissing',
          message: 'The run’s branch does not point at the result’s commit. Push it first.',
        });
      }
      const completed = completeStageJob(job, deps.clock, {
        ...input.claim,
        result: input.result,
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

/**
 * Points the run's branch at the tip of the bundle the runner pushed (ADR 0029). The import runs
 * while the job is locked and its lease checked, so a runner whose lease was taken over can
 * never write the branch after the new holder has.
 */
export function pushRunBranch(
  deps: StageJobDeps & { readonly branches: RunBranches },
  input: FencedWrite & { readonly bundlePath: string },
  signal: CancellationSignal,
): Promise<Result<RunBranchImport, FencedWriteFailure | WrongJobKind>> {
  return inUseCaseSpan(deps.tracer, 'pushRunBranch', () =>
    withFencedJob<RunBranchImport, WrongJobKind>(deps, input, async (job) =>
      job.subject.kind === 'ticket'
        ? ok(await deps.branches.importBundle(job, input.bundlePath, signal))
        : err(notATicketsJob),
    ),
  );
}

/** Stores a batch of the agent's session as the job's progress, within the job's limits. */
export function recordProgress(
  deps: StageJobDeps & { readonly progress: ProgressStore },
  input: FencedWrite & { readonly entries: readonly ProgressEntry[] },
): Promise<Result<{ readonly stored: number }, FencedWriteFailure | ProgressLimitReached>> {
  return inUseCaseSpan(deps.tracer, 'recordProgress', () =>
    withFencedJob<{ readonly stored: number }, FencedWriteFailure | ProgressLimitReached>(
      deps,
      input,
      async (job) => {
        const admitted = admitProgress(await deps.progress.totals(job), input.entries);
        if (!admitted.ok) {
          return admitted;
        }
        await deps.progress.append(job, input.entries, deps.clock.nowEpochMs());
        return ok({ stored: input.entries.length });
      },
    ),
  );
}

/** The refusal for a job ID that does not even parse: the same answer as for an unknown one. */
export function unknownJob(): Result<never, StageJobNotFound> {
  return err({
    code: 'StageJobNotFound',
    message: 'The organization has no stage job with this ID.',
  });
}
