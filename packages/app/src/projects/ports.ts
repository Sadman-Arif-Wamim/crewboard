import type { Project, ProjectDecision, RepositoryImport } from '@crewboard/domain';
import type { CancellationSignal, DomainError, OrgId, ProjectId, Result } from '@crewboard/kernel';

/**
 * The organization already has a project with this key. Keys are compared after the domain has
 * uppercased them, so `crew` and `CREW` are the same key.
 */
export type ProjectKeyTaken = DomainError<'ProjectKeyTaken'>;

export const projectKeyTaken: ProjectKeyTaken = {
  code: 'ProjectKeyTaken',
  message: 'This organization already has a project with that key. Choose another key.',
};

/** Where the project's event landed in the organization's log: its consistency token. */
export interface RecordedProject {
  readonly eventSeq: number;
}

/**
 * Projects, inside the transaction of the write that also stores its idempotency record, so the
 * project, its event and the record commit together or not at all.
 */
export interface ProjectStore {
  /**
   * Adds the project and appends its event, unless the organization already has a project with
   * its key: then writes nothing and leaves the transaction usable.
   */
  create(
    decision: ProjectDecision,
    traceId: string,
  ): Promise<Result<RecordedProject, ProjectKeyTaken>>;
}

/** Where a page of projects starts, and how long it is. */
export interface ProjectPageRequest {
  /** The page starts after this project; without it, at the organization's first project. */
  readonly afterId: ProjectId | undefined;
  readonly limit: number;
}

/** Projects read in one snapshot, with the organization's event log position in it. */
export interface ProjectSnapshot {
  /**
   * In id order. Project IDs are UUIDv7, so that is the order they were created in, to the
   * millisecond; within one millisecond it is random but stable.
   */
  readonly projects: readonly Project[];
  /** Those of the projects whose repository is ready; the others are still being set up. */
  readonly readyRepositories: ReadonlySet<ProjectId>;
  /** The latest attempt to import a repository into each of them that has had one. */
  readonly latestImports: ReadonlyMap<ProjectId, RepositoryImport>;
  /**
   * The `seq` of the organization's latest event in the same snapshot, or 0 before its first: a
   * live feed opened after it misses nothing the projects do not already show.
   */
  readonly eventSeq: number;
}

/** Reads the organization's projects, each call in its own read-only transaction. */
export interface ProjectReader {
  list(
    orgId: OrgId,
    page: ProjectPageRequest,
    signal: CancellationSignal,
  ): Promise<ProjectSnapshot>;
}
