import type { CommitId } from '@crewboard/domain';
import type {
  CancellationSignal,
  DomainError,
  OrgId,
  ProjectId,
  RunId,
  TicketId,
} from '@crewboard/kernel';
import type { TicketName } from '../tickets/ticket-name.ts';

/** The longest conflict summary kept, which the next build's agent is given. */
export const maxConflictSummaryLength = 16_000;

/** The commit a person approved, and the run whose branch holds it. */
export interface ApprovedCommit {
  readonly runId: RunId;
  readonly commit: CommitId;
}

/** Which approved commit to merge, for which ticket of which project. */
export interface MergeWork extends ApprovedCommit {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  /** What the merge commit calls the ticket. */
  readonly ticketName: TicketName;
}

/** What merging a commit into the project's `main` came to. */
export type MergeOutcome =
  | { readonly kind: 'merged'; readonly mergeCommit: CommitId }
  | {
      readonly kind: 'conflicted';
      /** The commit of `main` the work conflicts with, where the next build starts. */
      readonly mainCommit: CommitId;
      /** What conflicted. It names the repository's files, so it is untrusted text. */
      readonly summary: string;
    };

/** A project's `main`, as merging reads and moves it. Only called holding the repository's lock. */
export interface MainBranch {
  /**
   * Merges exactly `work.commit` as one merge commit, or changes nothing on `main` when it
   * conflicts. Merging a run that was merged before answers that merge again.
   */
  merge(work: MergeWork, signal: CancellationSignal): Promise<MergeOutcome>;
  /** The commit that merged the work into `main`; undefined if none did. */
  findMerge(work: MergeWork, signal: CancellationSignal): Promise<CommitId | undefined>;
}

/** A run's merge as it was decided, once per run. */
export interface RecordedMerge extends ApprovedCommit {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly outcome: MergeOutcome;
  readonly decidedAtEpochMs: number;
}

/** What merging reads and writes, inside one transaction of the organization. */
export interface MergeStore {
  /**
   * Takes the lock on the project's repository until the transaction ends, in every process, so
   * merges into one `main` run one after another. False, without waiting, when another holds it.
   */
  tryLockRepository(projectId: ProjectId): Promise<boolean>;
  /** The merge decided for the run; undefined before there is one. */
  findMerge(runId: RunId): Promise<RecordedMerge | undefined>;
  /** The last change a successful run made for the ticket; undefined before the first. */
  latestChange(ticketId: TicketId): Promise<ApprovedCommit | undefined>;
  /** Stores the merge and, when the work was merged, appends `ticket.merged`. */
  recordMerge(merge: RecordedMerge, traceId: string): Promise<void>;
}

/** The ticket has newer work than the run that asked to merge, which can therefore never merge. */
export type RunSuperseded = DomainError<'RunSuperseded'>;
