import type { ProjectKey, RepositoryNotReady } from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type OrgId,
  type ProjectId,
  type Result,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import {
  projectNotFound,
  type ProjectNotFound,
  type RepositoryReader,
} from './repository-ports.ts';

const nothingToExport: RepositoryNotReady = {
  code: 'RepositoryNotReady',
  message: 'The project’s repository is not ready, so there is nothing to download yet.',
};

/** Checks that a member may download the project's repository now, and answers the project's key. */
export function checkRepositoryExport(
  deps: { readonly reader: RepositoryReader; readonly tracer: Tracer },
  input: { readonly orgId: OrgId; readonly projectId: ProjectId },
  signal: CancellationSignal,
): Promise<Result<{ readonly projectKey: ProjectKey }, ProjectNotFound | RepositoryNotReady>> {
  return inUseCaseSpan(deps.tracer, 'checkRepositoryExport', async () => {
    const state = await deps.reader.stateOf(input.orgId, input.projectId, signal);
    if (state === undefined) {
      return err(projectNotFound);
    }
    return state.isReady ? ok({ projectKey: state.projectKey }) : err(nothingToExport);
  });
}
