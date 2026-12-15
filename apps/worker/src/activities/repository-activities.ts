import {
  recordRepositoryReady,
  type RecordedRepository,
  type RecordRepositoryReadyFailure,
  type Tracer,
} from '@crewboard/app';
import {
  repositoryStoreIn,
  withOrgTransaction,
  type EventStore,
  type TransactionPool,
} from '@crewboard/db';
import type { CommitId } from '@crewboard/domain';
import type { Clock, OrgId, ProjectId, Result } from '@crewboard/kernel';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { RepositoryConflict, RepositoryRequest } from '../repositories/create-repository.ts';

export interface RecordRepositoryRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly initialCommit: string;
  readonly traceId: string;
}

export interface RepositoryActivityDeps {
  /** `createRepository` with its git and folders. */
  readonly createRepository: (
    request: RepositoryRequest,
    signal: AbortSignal,
  ) => Promise<Result<CommitId, RepositoryConflict>>;
  /** `recordRepositoryReady` in a transaction of the request's organization. */
  readonly recordRepository: (
    request: RecordRepositoryRequest,
    signal: AbortSignal,
  ) => Promise<Result<RecordedRepository, RecordRepositoryReadyFailure>>;
}

/** Records a repository through Postgres, as the worker does. */
export function recordRepositoryInPostgres(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  readonly clock: Clock;
  readonly tracer: Tracer;
}): RepositoryActivityDeps['recordRepository'] {
  return (request, signal) =>
    withOrgTransaction(
      deps.pool,
      request.orgId,
      (transaction) =>
        recordRepositoryReady(
          {
            clock: deps.clock,
            store: repositoryStoreIn(transaction, deps.eventStore),
            tracer: deps.tracer,
          },
          request,
        ),
      { signal },
    );
}

/**
 * The activities of the repository workflow. A failure that retrying cannot fix is thrown as a
 * non-retryable `ApplicationFailure` typed with its error code, so the workflow fails once
 * (ADR 0025). Anything else thrown, such as git timing out or Postgres being away, is retried.
 */
export function createRepositoryActivities(deps: RepositoryActivityDeps) {
  return {
    /** Creates the project's bare repository and returns its first commit. */
    createProjectRepository: async (request: RepositoryRequest): Promise<string> => {
      const context = Context.current();
      // An early heartbeat lets Temporal notice a lost worker quickly, and delivers cancellation.
      context.heartbeat();
      const created = await deps.createRepository(request, context.cancellationSignal);
      if (!created.ok) {
        throw ApplicationFailure.nonRetryable(created.error.message, created.error.code);
      }
      context.log.info('repository created', {
        org_id: request.orgId,
        project_id: request.projectId,
        initial_commit: created.value,
      });
      return created.value;
    },

    /** Records `repository.ready`, once. A record of another commit is a conflict. */
    recordProjectRepository: async (request: RecordRepositoryRequest): Promise<void> => {
      const recorded = await deps.recordRepository(request, Context.current().cancellationSignal);
      if (!recorded.ok) {
        throw ApplicationFailure.nonRetryable(recorded.error.message, recorded.error.code);
      }
      if (
        recorded.value.kind === 'already-recorded' &&
        recorded.value.repository.initialCommit !== request.initialCommit
      ) {
        throw ApplicationFailure.nonRetryable(
          'The project’s repository was recorded with another first commit.',
          'RepositoryConflict',
        );
      }
    },
  };
}

export type RepositoryActivities = ReturnType<typeof createRepositoryActivities>;
