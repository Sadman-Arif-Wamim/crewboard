import type {
  AcceptanceCriterion,
  AbandonedStageJob,
  AgentProfile,
  AgentRole,
  CommitId,
  CompletedStageJob,
  FencingToken,
  Lane,
  LeaseClaim,
  LeasedStageJob,
  ProgressEntry,
  ProgressTotals,
  QueuedStageJob,
  RunnerReport,
  StageJob,
  StageJobAbandoned,
  StageJobClaimed,
  StageJobCompleted,
  StageJobReleased,
  StageJobWork,
  TicketDescription,
  TicketKey,
  TicketTitle,
} from '@crewboard/domain';
import type { CancellationSignal, OrgId, RunnerId, StageJobId } from '@crewboard/kernel';

/** What a runner is told of a job's ticket: the text its agent works from. */
export interface JobTicket {
  /** Names the ticket in the run's commit. Not for the agent. */
  readonly key: TicketKey;
  readonly title: TicketTitle;
  readonly description: TicketDescription;
  /** The runner reads them as the end of the description (ADR 0058). */
  readonly acceptanceCriteria: readonly AcceptanceCriterion[];
  readonly lane: Lane;
  /** What was said when the work was sent back, and why the last attempt at this build failed. */
  readonly notes: string | null;
}

/** Reads a stage job outside any write, in a transaction of its own. */
export interface StageJobReader {
  /** The organization's job, as it is now; undefined if the organization has none. */
  findJob(orgId: OrgId, id: StageJobId, signal: CancellationSignal): Promise<StageJob | undefined>;
  /**
   * The organization's job and its ticket, read from one snapshot; undefined if the
   * organization has no such job. A brief's job has no ticket.
   */
  findJobWithTicket(
    orgId: OrgId,
    id: StageJobId,
    signal: CancellationSignal,
  ): Promise<{ readonly job: StageJob; readonly ticket: JobTicket | undefined } | undefined>;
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
  /** Stores what the runner says of itself now; writes nothing when it is as stored. */
  recordReport(runnerId: RunnerId, report: RunnerReport): Promise<void>;
  /** The organization's agent profile, the default one until an admin edits it (ADR 0043). */
  agentProfile(): Promise<AgentProfile>;
  /**
   * The organization's oldest job that is queued for one of `roles`, or whose lease ran out by
   * `nowEpochMs` and must be abandoned, whatever its role, locked until the transaction ends. Jobs other transactions have locked are
   * skipped, so two runners claiming at once never get the same one. Undefined if there is none.
   */
  lockNextDue(nowEpochMs: number, roles: readonly AgentRole[]): Promise<StageJob | undefined>;
  /** The job, locked until the transaction ends; undefined if the organization has none. */
  lock(id: StageJobId): Promise<StageJob | undefined>;
  /**
   * Whether the run whose work the job starts from passed its tests on the job's base commit, and
   * not only on a second run of them (ADR 0050).
   */
  testsPassedOnBase(job: StageJobWork): Promise<boolean>;
  /** Whether the planner's run of this job proposed a plan (ADR 0037). */
  hasProposal(id: StageJobId): Promise<boolean>;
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
  /**
   * Ends the job without a result, if it is still open with the token it had when locked, and
   * appends its event.
   */
  saveAbandoned(job: AbandonedStageJob, event: StageJobAbandoned, traceId: string): Promise<void>;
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

/** What importing a run's branch came to. */
export type RunBranchImport =
  | { readonly kind: 'imported'; readonly commit: CommitId }
  /** The bundle is not a branch this job may push; `message` says why. */
  | { readonly kind: 'refused'; readonly message: string }
  /** The server runs as much git as it may; try again later. */
  | { readonly kind: 'busy' }
  | { readonly kind: 'timed-out' };

/**
 * The run branches in each project's repository (ADR 0029). Importing writes only the job's own
 * branch, `refs/heads/crewboard/<ticket>/<run>`, and never any other ref.
 */
export interface RunBranches {
  /** The commit the job's run branch points at; undefined if the branch does not exist. */
  tipOf(job: StageJobWork, signal: CancellationSignal): Promise<CommitId | undefined>;
  /**
   * Checks the bundle at `bundlePath` (one ref, the job's branch, built on its base commit) and
   * points the job's branch at its tip.
   */
  importBundle(
    job: LeasedStageJob,
    bundlePath: string,
    signal: CancellationSignal,
  ): Promise<RunBranchImport>;
}

/**
 * A job's progress entries, inside the transaction of a runner's fenced write. The job is locked,
 * so totals cannot change between reading them and appending.
 */
export interface ProgressStore {
  /** How many entries the job holds, and how many bytes of them. */
  totals(job: LeasedStageJob): Promise<ProgressTotals>;
  /** Appends the entries after the job's last one, recording the lease's token on each. */
  append(job: LeasedStageJob, entries: readonly ProgressEntry[], nowEpochMs: number): Promise<void>;
}
