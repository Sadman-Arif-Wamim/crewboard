import type {
  EngineName,
  ProgressEntry,
  RunLimits,
  StageJob,
  StageJobNotFound,
  StageJobSubject,
} from '@crewboard/domain';
import type {
  CancellationSignal,
  DomainError,
  OrgId,
  ProjectId,
  Result,
  RunId,
  RunnerId,
  StageJobId,
} from '@crewboard/kernel';
import type { TicketName } from '../tickets/ticket-name.ts';

/** The organization has no job in a run with this ID. */
export type RunNotFound = DomainError<'RunNotFound'>;

export const runNotFound: RunNotFound = {
  code: 'RunNotFound',
  message: 'The organization has no such run.',
};

/** The run has no job with this ID. */
export const runJobNotFound: StageJobNotFound = {
  code: 'StageJobNotFound',
  message: 'The run has no such job.',
};

/** One job of a run, as its organization's members see it. */
export interface RunJob {
  readonly job: StageJob;
  /**
   * When the job's current or last lease was granted, by the app's clock; null if no runner
   * claimed it yet, or if it was claimed before the time was recorded (ADR 0038).
   */
  readonly leasedAtEpochMs: number | null;
  /**
   * When retention deleted the job's progress entries (ADR 0042); null while they exist, and for
   * a job that is still open.
   */
  readonly progressPrunedAtEpochMs: number | null;
  /** The trace of the decision that queued the job; null for a job queued before it was recorded. */
  readonly traceId: string | null;
  /**
   * The engines a queued job waits for, when no paired runner has any of them (ADR 0043); null
   * when one does, and for a job that is not queued.
   */
  readonly waitingFor: readonly EngineName[] | null;
  /**
   * What its run may use, or might have (ADR 0049); null for a job no runner claimed, or claimed
   * before limits were recorded.
   */
  readonly limits: RunLimits | null;
}

/** A run: the jobs of one ticket's stage run or of one brief's planner, read in one snapshot. */
export interface RunSnapshot {
  readonly runId: RunId;
  readonly projectId: ProjectId;
  readonly subject: StageJobSubject;
  /** What the ticket it works on is called; undefined for a planner's run, which has none. */
  readonly ticket: TicketName | undefined;
  /** In the order they were queued, oldest first. A run exists only once it has a job. */
  readonly jobs: readonly [RunJob, ...RunJob[]];
  /** The names of the runners that hold the jobs' leases now. Runners name themselves. */
  readonly runnerNames: ReadonlyMap<RunnerId, string>;
  /** The `seq` of the organization's latest event in the same snapshot. */
  readonly eventSeq: number;
}

/** One stored progress entry of a job, as its runner reported it. */
export interface ProgressRecord {
  /** 1 for the job's first entry; numbered by the server, without gaps. */
  readonly seq: number;
  readonly recordedAtEpochMs: number;
  /** Written by an agent: untrusted text. */
  readonly entry: ProgressEntry;
}

/** Where a page of a job's progress starts, and how long it is. */
export interface ProgressPageRequest {
  /** The page starts after this entry; 0 for the job's first. */
  readonly afterSeq: number;
  readonly limit: number;
}

/** A page of a job's progress, read in one snapshot with whether the job has ended. */
export interface ProgressPage {
  /** In `seq` order. */
  readonly entries: readonly ProgressRecord[];
  /**
   * The job had completed or been abandoned when the page was read. Only a lease's holder can
   * add progress, so once this is true, no entry will follow the job's last one.
   */
  readonly jobEnded: boolean;
}

/** Reads runs for members, each call in its own read-only snapshot of the organization. */
export interface RunReader {
  read(
    orgId: OrgId,
    runId: RunId,
    signal: CancellationSignal,
  ): Promise<Result<RunSnapshot, RunNotFound>>;
  readProgress(
    orgId: OrgId,
    runId: RunId,
    jobId: StageJobId,
    page: ProgressPageRequest,
    signal: CancellationSignal,
  ): Promise<Result<ProgressPage, RunNotFound | StageJobNotFound>>;
}
