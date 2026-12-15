// Creates a project's repository, then records it (ADR 0025). Deterministic, like every workflow
// (ADR 0004): git and Postgres are reached only through the two activities.
import { parseStartingPoint } from '@crewboard/domain';
import { OrgId, ProjectId } from '@crewboard/kernel';
import { ApplicationFailure, proxyActivities } from '@temporalio/workflow';
import type { RepositoryActivities } from '../activities/repository-activities.ts';

/** What the outbox consumer starts the workflow with: plain JSON, parsed here. */
export interface ProvisionRepositoryInput {
  readonly orgId: string;
  readonly projectId: string;
  /** The seed recorded on the project, or `null` for an empty repository. */
  readonly seed: string | null;
  /** The project's creation time, which dates the first commit. */
  readonly createdAtEpochMs: number;
  /** The trace ID of the project's `project.created`, recorded on `repository.ready`. */
  readonly traceId: string;
}

export interface ProvisionRepositoryResult {
  readonly initialCommit: string;
}

// Retryable faults, such as git timing out or Postgres being away, are retried for up to an
// hour, backing off to one attempt a minute. A conflict or invalid input fails at once: the
// activities throw those as non-retryable.
const { createProjectRepository, recordProjectRepository } = proxyActivities<RepositoryActivities>({
  scheduleToCloseTimeout: '1 hour',
  startToCloseTimeout: '2 minutes',
  retry: {
    initialInterval: '1 second',
    backoffCoefficient: 2,
    maximumInterval: '1 minute',
  },
});

function refuse(error: { readonly code: string; readonly message: string }): never {
  throw ApplicationFailure.nonRetryable(error.message, error.code);
}

/** Creates the project's bare repository with its first commit, and records `repository.ready`. */
export async function provisionRepository(
  input: ProvisionRepositoryInput,
): Promise<ProvisionRepositoryResult> {
  const orgId = OrgId.parse(input.orgId);
  if (!orgId.ok) {
    return refuse(orgId.error);
  }
  const projectId = ProjectId.parse(input.projectId);
  if (!projectId.ok) {
    return refuse(projectId.error);
  }
  const startingPoint = parseStartingPoint(input.seed ?? undefined);
  if (!startingPoint.ok) {
    return refuse(startingPoint.error);
  }

  const initialCommit = await createProjectRepository({
    orgId: orgId.value,
    projectId: projectId.value,
    startingPoint: startingPoint.value,
    createdAtEpochMs: input.createdAtEpochMs,
  });
  await recordProjectRepository({
    orgId: orgId.value,
    projectId: projectId.value,
    initialCommit,
    traceId: input.traceId,
  });
  return { initialCommit };
}
