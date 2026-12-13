import type { ProjectDecision } from '@crewboard/domain';
import type { DomainError, Result } from '@crewboard/kernel';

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
