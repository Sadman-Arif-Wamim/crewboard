// Imports a repository a person uploaded (ADR 0051). Deterministic, like every workflow (ADR 0004).
// However preparing it goes, the attempt ends: with its repository, or with a reason the person sees.
import { importFailureReasons, type ImportFailureReason } from '@crewboard/domain';
import { ImportId, OrgId, ProjectId, type Result } from '@crewboard/kernel';
import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  log,
  proxyActivities,
  TimeoutFailure,
} from '@temporalio/workflow';
import type { ImportActivities } from '../activities/import-activities.ts';

/** What the outbox consumer starts the workflow with: plain JSON, parsed here. */
export interface ImportRepositoryInput {
  readonly orgId: string;
  readonly projectId: string;
  readonly importId: string;
  /** The trace ID of the request that asked for the import. */
  readonly traceId: string;
}

export interface ImportRepositoryResult {
  /** Why it failed; null when the repository is ready. */
  readonly reason: ImportFailureReason | null;
}

const retry = {
  initialInterval: '1 second',
  backoffCoefficient: 2,
  maximumInterval: '1 minute',
} as const;

// Longer than the longest allowed import, since a worker prepares few at once and the rest wait;
// shorter than the two hours after which another attempt may replace this one.
const { prepareRepositoryImport } = proxyActivities<ImportActivities>({
  scheduleToCloseTimeout: '90 minutes',
  startToCloseTimeout: '90 minutes',
  heartbeatTimeout: '1 minute',
  retry,
});
const { finishRepositoryImport, discardRepositoryImport } = proxyActivities<ImportActivities>({
  scheduleToCloseTimeout: '20 minutes',
  startToCloseTimeout: '2 minutes',
  retry,
});
// Until it works: a person waits for the reason, and may only then try again.
const { failRepositoryImport } = proxyActivities<ImportActivities>({
  startToCloseTimeout: '2 minutes',
  retry,
});

function parsed<T>(result: Result<T, { readonly code: string; readonly message: string }>): T {
  if (!result.ok) {
    throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
  }
  return result.value;
}

/** The reason an activity's failure carries, or that the server is to blame. */
function reasonOf(error: unknown): ImportFailureReason {
  const cause = error instanceof ActivityFailure ? error.cause : error;
  if (cause instanceof TimeoutFailure) {
    return 'timed_out';
  }
  const detail: unknown = cause instanceof ApplicationFailure ? cause.details?.[0] : undefined;
  return importFailureReasons.find((reason) => reason === detail) ?? 'server_fault';
}

export async function importRepository(
  input: ImportRepositoryInput,
): Promise<ImportRepositoryResult> {
  const request = {
    orgId: parsed(OrgId.parse(input.orgId)),
    projectId: parsed(ProjectId.parse(input.projectId)),
    importId: parsed(ImportId.parse(input.importId)),
    traceId: input.traceId,
  };
  let reason: ImportFailureReason | null = null;
  try {
    const commit = await prepareRepositoryImport(request);
    await finishRepositoryImport({ ...request, commit });
  } catch (error) {
    reason = reasonOf(error);
  }
  // An operator who cancels the workflow still leaves the person a reason, and no files.
  return CancellationScope.nonCancellable(async () => {
    if (reason !== null) {
      await failRepositoryImport({ ...request, reason });
    }
    try {
      await discardRepositoryImport(request);
    } catch {
      // The import has ended either way; the hourly sweep removes what is left.
      log.warn('the files of an ended import are left for the sweep');
    }
    return { reason };
  });
}
