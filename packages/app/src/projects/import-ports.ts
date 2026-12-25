import type {
  ImportableProject,
  ImportDecision,
  ImportFailure,
  ImportPhase,
  RunningImport,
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
  /** The attempt, unless it has ended. */
  findRunning(importId: ImportId): Promise<RunningImport | undefined>;
  /**
   * Records what the worker is doing, and how many bytes have arrived if it says so. False when the
   * attempt has ended: then nothing changes.
   */
  savePhase(importId: ImportId, phase: ImportPhase, receivedBytes?: number): Promise<boolean>;
  saveFailure(failure: ImportFailure, traceId: string): Promise<void>;
  saveSuccess(attempt: SucceededImport): Promise<void>;
}
