import type {
  ImportableProject,
  ImportDecision,
  ImportFailure,
  ImportPhase,
  SucceededImport,
} from '@crewboard/domain';
import type { ImportId, ProjectId, Result } from '@crewboard/kernel';
import type { ProjectNotFound } from './repository-ports.ts';

/**
 * Attempts to import repositories (ADR 0051), inside one transaction of the organization that owns
 * them, so an attempt and its events commit together or not at all.
 */
export interface ImportStore {
  /**
   * Reads what decides about the project's imports, and locks the project until the transaction
   * ends. Everything that starts or ends an attempt takes this lock first, so two can't interleave.
   */
  lockProject(projectId: ProjectId): Promise<Result<ImportableProject, ProjectNotFound>>;
  /** Adds the attempt, after ending the one it replaces. Returns the `seq` of its event. */
  create(decision: ImportDecision, traceId: string): Promise<{ readonly eventSeq: number }>;
  /** Records what the worker is doing. False when the attempt has ended: then nothing changes. */
  savePhase(importId: ImportId, phase: ImportPhase): Promise<boolean>;
  saveFailure(failure: ImportFailure, traceId: string): Promise<void>;
  saveSuccess(attempt: SucceededImport): Promise<void>;
}
