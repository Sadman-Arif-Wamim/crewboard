import type { CommitId, ProjectSummary } from '@crewboard/domain';
import type { CancellationSignal, OrgId, ProjectId, Result } from '@crewboard/kernel';
import type { ProjectNotFound } from './repository-ports.ts';

/** Which summary a project has: of what commit, and in what format. */
export interface SummaryVersion {
  readonly commit: CommitId;
  readonly format: number;
}

/** A summary of a project's main at one commit. */
export interface MadeSummary {
  readonly commit: CommitId;
  readonly summary: ProjectSummary;
}

/** Reads one project's summary, each call in its own read-only transaction. */
export interface ProjectSummaryReader {
  /** Undefined while the project has none in the format this release knows. */
  summaryOf(
    orgId: OrgId,
    projectId: ProjectId,
    signal: CancellationSignal,
  ): Promise<Result<MadeSummary | undefined, ProjectNotFound>>;
}

/** Projects' summaries, one each. */
export interface ProjectSummaryStore {
  versionOf(
    orgId: OrgId,
    projectId: ProjectId,
    signal: CancellationSignal,
  ): Promise<SummaryVersion | undefined>;
  /**
   * Saves a summary in place of `replaced`, or as the project's first when that is undefined. False,
   * and nothing is saved, when the project has another one by now.
   */
  save(
    made: MadeSummary & {
      readonly orgId: OrgId;
      readonly projectId: ProjectId;
      readonly format: number;
      readonly madeAtEpochMs: number;
    },
    replaced: SummaryVersion | undefined,
    signal: CancellationSignal,
  ): Promise<boolean>;
}
