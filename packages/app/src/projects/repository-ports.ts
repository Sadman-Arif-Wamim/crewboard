import type { ProjectRepository, RepositoryDecision, StartingPoint } from '@crewboard/domain';
import type { DomainError, ProjectId, Result } from '@crewboard/kernel';

/** The organization has no project with this ID. */
export type ProjectNotFound = DomainError<'ProjectNotFound'>;

export const projectNotFound: ProjectNotFound = {
  code: 'ProjectNotFound',
  message: 'The organization has no project with that ID.',
};

/** What recording a ready repository did. */
export type RecordedRepository =
  /** It was recorded now, and its `repository.ready` event landed at `eventSeq`. */
  | { readonly kind: 'recorded'; readonly eventSeq: number }
  /** It had been recorded before, as `repository` holds; nothing was written. */
  | { readonly kind: 'already-recorded'; readonly repository: ProjectRepository };

/**
 * Projects' repositories, inside one transaction of the organization that owns them, so a
 * repository and its event commit together or not at all.
 */
export interface RepositoryStore {
  /** What the project's repository starts from, as recorded when the project was created. */
  startingPointOf(projectId: ProjectId): Promise<Result<StartingPoint, ProjectNotFound>>;
  /**
   * Records the repository and appends its event, unless the project's repository was already
   * recorded: then writes nothing and returns what was recorded, so the event is appended once.
   */
  record(
    decision: RepositoryDecision,
    traceId: string,
  ): Promise<Result<RecordedRepository, ProjectNotFound>>;
}
