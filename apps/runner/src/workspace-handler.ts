// Runs each claimed job in a workspace of its own (P1-23): fetches the job's repository through
// the API, checks out its base commit on the run's branch, hands the workspace to the handler
// that does the work, and removes the workspace however the job ends. The claim loop stays as it
// is: this is the JobHandler it runs.
import { parseCommitId } from '@crewboard/domain';
import {
  BriefId,
  ProjectId,
  RunId,
  StageJobId,
  TicketId,
  type OrgId,
  type Result,
} from '@crewboard/kernel';
import type { ClaimedJob, RepositoryApi } from './api.ts';
import { saveBundle } from './bundle-download.ts';
import { failedRun } from './run-work.ts';
import type { JobHandler, JobResult } from './job-handler.ts';
import {
  BaseCommitMissing,
  type Workspace,
  type WorkspaceJob,
  type Workspaces,
} from './workspace.ts';

/** Does a job's work in the workspace made for it. */
export interface WorkspaceJobHandler {
  run(job: ClaimedJob, workspace: Workspace, signal: AbortSignal): Promise<JobResult>;
}

export interface WorkspaceHandlerLog {
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface WorkspaceHandlerDeps {
  readonly orgId: OrgId;
  readonly repositories: RepositoryApi;
  readonly workspaces: Workspaces;
  /** From CREWBOARD_RUNNER_MAX_BUNDLE_BYTES. */
  readonly maxBundleBytes: number;
  readonly log: WorkspaceHandlerLog;
}

function failed(...args: Parameters<typeof failedRun>): JobResult {
  return { kind: 'finished', result: failedRun(...args) };
}
const stopped: JobResult = { kind: 'stopped' };

/** Never aborts: a workspace is removed even when the job was stopped. */
const unstoppable = new AbortController().signal;

function parsed<T>(result: Result<T, unknown>): T | undefined {
  return result.ok ? result.value : undefined;
}

/** The job's IDs and base commit, parsed; undefined if the server sent one that does not parse. */
function workspaceJobOf(orgId: OrgId, job: ClaimedJob): WorkspaceJob | undefined {
  const id = parsed(StageJobId.parse(job.id));
  const projectId = parsed(ProjectId.parse(job.projectId));
  // Exactly one: the server never sends a job with both or neither.
  const subjectId =
    job.ticketId !== null && job.briefId === null
      ? parsed(TicketId.parse(job.ticketId))
      : job.ticketId === null && job.briefId !== null
        ? parsed(BriefId.parse(job.briefId))
        : undefined;
  const runId = parsed(RunId.parse(job.runId));
  const baseCommit = parsed(parseCommitId(job.baseCommit));
  const baseRunId = job.baseRunId === null ? null : parsed(RunId.parse(job.baseRunId));
  if (
    id === undefined ||
    projectId === undefined ||
    subjectId === undefined ||
    runId === undefined ||
    baseCommit === undefined ||
    baseRunId === undefined
  ) {
    return undefined;
  }
  return { id, orgId, projectId, subjectId, runId, baseCommit, baseRunId };
}

export function inWorkspaces(deps: WorkspaceHandlerDeps, inner: WorkspaceJobHandler): JobHandler {
  const { log } = deps;

  /** The workspace for the job, or how the job ends without one. */
  async function prepare(
    job: ClaimedJob,
    target: WorkspaceJob,
    signal: AbortSignal,
  ): Promise<Workspace | JobResult> {
    const answer = await deps.repositories.fetchRepository(job, signal);
    switch (answer.kind) {
      case 'lost':
      case 'revoked':
        // The claim loop learns the same from its next renewal, and settles the job then.
        return stopped;
      case 'unavailable':
        log.warn(
          { job_id: job.id, base_commit: job.baseCommit },
          'the job’s base commit is not on the branch it starts from, so the job fails',
        );
        return failed(
          'repository_unavailable',
          'The job’s base commit is not on its project’s main, nor on the branch of the run it continues from.',
        );
      case 'bundle':
        break;
    }
    const download = await saveBundle(answer.body, answer.sizeBytes, {
      path: deps.workspaces.downloadPath(target),
      maxBytes: deps.maxBundleBytes,
      signal,
    });
    if (download.kind === 'too-large') {
      log.warn(
        { job_id: job.id, max_bytes: deps.maxBundleBytes },
        'the job’s repository is larger than CREWBOARD_RUNNER_MAX_BUNDLE_BYTES, so the job fails',
      );
      return failed(
        'repository_too_large',
        'The job’s repository is larger than the runner accepts, CREWBOARD_RUNNER_MAX_BUNDLE_BYTES.',
      );
    }
    try {
      return await deps.workspaces.create(target, signal);
    } catch (error) {
      if (error instanceof BaseCommitMissing) {
        log.warn({ job_id: job.id }, `${error.message} The job fails.`);
        return failed('repository_unavailable', error.message);
      }
      throw error;
    }
  }

  return {
    run: async (job, signal) => {
      const target = workspaceJobOf(deps.orgId, job);
      if (target === undefined) {
        log.error({ job_id: job.id }, 'the server sent a job whose IDs do not parse, so it fails');
        return failed('invalid_job', 'The server sent a job whose IDs do not parse.');
      }
      try {
        const prepared = await prepare(job, target, signal);
        if ('kind' in prepared) {
          return prepared;
        }
        return await inner.run(job, prepared, signal);
      } finally {
        try {
          await deps.workspaces.remove(target, unstoppable);
        } catch (error) {
          // The sweep at the next start removes what is left.
          log.error({ err: error, job_id: job.id }, 'could not remove the job’s workspace');
        }
      }
    },
  };
}
