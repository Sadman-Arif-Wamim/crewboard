import type {
  CompletedStageJob,
  FencingToken,
  LeaseClaim,
  LeasedStageJob,
  QueuedStageJob,
  StageJob,
  StageJobClaimed,
  StageJobCompleted,
  StageJobReleased,
} from '@crewboard/domain';
import type { CancellationSignal, OrgId, StageJobId } from '@crewboard/kernel';

/** Reads a stage job outside any write, in a transaction of its own. */
export interface StageJobReader {
  /** The organization's job, as it is now; undefined if the organization has none. */
  findJob(orgId: OrgId, id: StageJobId, signal: CancellationSignal): Promise<StageJob | undefined>;
}

/**
 * Stage jobs inside the transaction of a runner's write, which also stores its idempotency
 * record. Every time comes from the app's clock as a parameter, never the database's, so the
 * domain and the database judge lease expiry alike (ADR 0027).
 *
 * Every save is a conditional update on what the use case read, and throws if no row matched:
 * the job is locked, so a mismatch means a bug, never a race.
 */
export interface StageJobStore {
  /**
   * The organization's oldest job a runner may claim at `nowEpochMs`, queued or with a lease
   * that ran out, locked until the transaction ends. Jobs other transactions have locked are
   * skipped, so two runners claiming at once never get the same one. Undefined if there is none.
   */
  lockNextClaimable(nowEpochMs: number): Promise<StageJob | undefined>;
  /** The job, locked until the transaction ends; undefined if the organization has none. */
  lock(id: StageJobId): Promise<StageJob | undefined>;
  /**
   * Stores the new lease, if the job still has the token it had when locked, and appends the
   * claim's event. Answers the event's seq.
   */
  saveClaim(
    job: LeasedStageJob,
    previousToken: FencingToken,
    event: StageJobClaimed,
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  /** Stores the renewed expiry, if `claim` still holds the job's lease at `nowEpochMs`. */
  saveRenewal(job: LeasedStageJob, claim: LeaseClaim, nowEpochMs: number): Promise<void>;
  /** Queues the job again, if `claim` still holds its lease at `nowEpochMs`, with its event. */
  saveRelease(
    job: QueuedStageJob,
    claim: LeaseClaim,
    nowEpochMs: number,
    event: StageJobReleased,
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  /** Finishes the job, if `claim` still holds its lease at `nowEpochMs`, with its event. */
  saveCompletion(
    job: CompletedStageJob,
    claim: LeaseClaim,
    nowEpochMs: number,
    event: StageJobCompleted,
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
}
