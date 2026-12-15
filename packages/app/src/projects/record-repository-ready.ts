import { decideRepositoryReady, parseCommitId, type InvalidCommitId } from '@crewboard/domain';
import type { Clock, OrgId, ProjectId, Result } from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProjectNotFound, RecordedRepository, RepositoryStore } from './repository-ports.ts';

export interface RecordRepositoryReadyDeps {
  readonly clock: Clock;
  /** Inside a transaction of `input.orgId`. */
  readonly store: RepositoryStore;
  readonly tracer: Tracer;
}

export type RecordRepositoryReadyFailure = InvalidCommitId | ProjectNotFound;

/**
 * Records that a project's repository exists with its first commit on `main`. Safe to repeat:
 * only the first call appends `repository.ready`.
 */
export function recordRepositoryReady(
  deps: RecordRepositoryReadyDeps,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    /** As git printed it. */
    readonly initialCommit: string;
    /** The W3C trace ID to record on the event: that of the project's `project.created`. */
    readonly traceId: string;
  },
): Promise<Result<RecordedRepository, RecordRepositoryReadyFailure>> {
  return inUseCaseSpan(deps.tracer, 'recordRepositoryReady', async () => {
    const initialCommit = parseCommitId(input.initialCommit);
    if (!initialCommit.ok) {
      return initialCommit;
    }
    const decision = decideRepositoryReady(deps, {
      orgId: input.orgId,
      projectId: input.projectId,
      initialCommit: initialCommit.value,
    });
    return deps.store.record(decision, input.traceId);
  });
}
