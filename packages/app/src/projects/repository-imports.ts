// Importing a repository a person already has into a project (ADR 0051). A person asks for it, the
// worker does it, and its end is recorded here: the repository or the reason, never neither. The
// file work an end needs runs while the project is locked, so an attempt that has been replaced
// can neither put its repository in place nor remove the one that replaced it.
import {
  decideImport,
  decideImportFailed,
  decideImportSucceeded,
  type ImportedFrom,
  type ImportFailureReason,
  type ImportInProgress,
  type ImportPhase,
  type InvalidCommitId,
  type ProjectNotImported,
  type RepositoryAlreadyReady,
  type RunningImport,
} from '@crewboard/domain';
import {
  ok,
  type Clock,
  type IdGenerator,
  type ImportId,
  type OrgId,
  type ProjectId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ImportStore } from './import-ports.ts';
import { recordRepositoryReady } from './record-repository-ready.ts';
import type { ProjectNotFound, RepositoryStore } from './repository-ports.ts';

export interface RequestImportDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside the write route's transaction, which also stores its idempotency record. */
  readonly store: ImportStore;
  readonly tracer: Tracer;
}

export type RequestImportFailure =
  ProjectNotFound | ProjectNotImported | RepositoryAlreadyReady | ImportInProgress;

/** Starts an attempt to import what the person uploaded or named; the outbox tells the worker. */
export function requestImport(
  deps: RequestImportDeps,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly from: ImportedFrom;
    readonly requestedBy: UserId;
    /** The W3C trace ID of the request, recorded on the event. */
    readonly traceId: string;
  },
): Promise<
  Result<{ readonly attempt: RunningImport; readonly eventSeq: number }, RequestImportFailure>
> {
  return inUseCaseSpan(deps.tracer, 'requestImport', async () => {
    const { traceId, ...request } = input;
    const project = await deps.store.lockProject(input.projectId);
    if (!project.ok) {
      return project;
    }
    const decision = decideImport(deps, project.value, request);
    if (!decision.ok) {
      return decision;
    }
    const { eventSeq } = await deps.store.create(decision.value, traceId);
    return ok({ attempt: decision.value.attempt, eventSeq });
  });
}

/** Where a running attempt's repository comes from. Undefined when the attempt has ended. */
export function readImportSource(
  deps: { readonly store: ImportStore; readonly tracer: Tracer },
  importId: ImportId,
): Promise<ImportedFrom | undefined> {
  return inUseCaseSpan(deps.tracer, 'readImportSource', () => deps.store.findRunning(importId));
}

/** Records what the worker is doing. False when the attempt has ended, so its work can stop. */
export function reportImportPhase(
  deps: { readonly store: ImportStore; readonly tracer: Tracer },
  input: {
    readonly importId: ImportId;
    readonly phase: ImportPhase;
    /** How much of a repository that is being fetched has arrived. */
    readonly receivedBytes?: number;
  },
): Promise<boolean> {
  return inUseCaseSpan(deps.tracer, 'reportImportPhase', () =>
    deps.store.savePhase(input.importId, input.phase, input.receivedBytes),
  );
}

export interface EndImportDeps {
  readonly clock: Clock;
  /** Both inside one transaction of `input.orgId`. */
  readonly store: ImportStore;
  readonly repositories: RepositoryStore;
  readonly tracer: Tracer;
}

export interface EndedImport {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly importId: ImportId;
  /** The trace ID of the request that asked for the import. */
  readonly traceId: string;
}

/** `already-ended`: by an earlier try of the same call, or because another attempt replaced it. */
export type ImportEnd = 'recorded' | 'already-ended';

/** The attempt, if it is the one running, with its project locked until the transaction ends. */
async function lockAttempt(
  store: ImportStore,
  input: EndedImport,
): Promise<Result<RunningImport | undefined, ProjectNotFound>> {
  const project = await store.lockProject(input.projectId);
  if (!project.ok) {
    return project;
  }
  const { running } = project.value;
  return ok(running?.id === input.importId ? running : undefined);
}

/**
 * Puts the checked repository in place with `place`, and records that it is ready. `place` runs
 * only for the running attempt and must be safe to repeat: the transaction may still fail after it.
 */
export function finishImport(
  deps: EndImportDeps,
  input: EndedImport & {
    /** The commit of the imported branch, as git printed it. */
    readonly commit: string;
  },
  place: () => Promise<void>,
): Promise<Result<ImportEnd, ProjectNotFound | InvalidCommitId>> {
  return inUseCaseSpan(deps.tracer, 'finishImport', async () => {
    const attempt = await lockAttempt(deps.store, input);
    if (!attempt.ok) {
      return attempt;
    }
    if (attempt.value === undefined) {
      return ok('already-ended');
    }
    await place();
    const { orgId, projectId, commit, traceId } = input;
    const recorded = await recordRepositoryReady(
      { clock: deps.clock, store: deps.repositories, tracer: deps.tracer },
      { orgId, projectId, initialCommit: commit, traceId },
    );
    if (!recorded.ok) {
      return recorded;
    }
    await deps.store.saveSuccess(decideImportSucceeded(deps, attempt.value));
    return ok('recorded');
  });
}

/**
 * Records why the attempt failed. `removeRepository` runs only for the running attempt, and removes
 * whatever it had put in place before its record failed.
 */
export function failImport(
  deps: Omit<EndImportDeps, 'repositories'>,
  input: EndedImport & { readonly reason: ImportFailureReason },
  removeRepository: () => Promise<void>,
): Promise<Result<ImportEnd, ProjectNotFound>> {
  return inUseCaseSpan(deps.tracer, 'failImport', async () => {
    const attempt = await lockAttempt(deps.store, input);
    if (!attempt.ok) {
      return attempt;
    }
    if (attempt.value === undefined) {
      return ok('already-ended');
    }
    await removeRepository();
    const failure = decideImportFailed(deps, attempt.value, input.reason);
    await deps.store.saveFailure(failure, input.traceId);
    return ok('recorded');
  });
}
