// The activity that makes a project's summary (ADR 0055).
import { updateProjectSummary, type UpdatedSummary, type UpdateSummaryDeps } from '@crewboard/app';
import type { CommitId, ProjectSummary } from '@crewboard/domain';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import { Context } from '@temporalio/activity';
import type { Limiter } from '../limiter.ts';

interface SummaryRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
}

export interface SummaryActivityDeps extends Pick<UpdateSummaryDeps, 'clock' | 'store' | 'tracer'> {
  /** `readMainCommit` and `readSummary` with their git and folder. */
  readonly readMain: (request: SummaryRequest, signal: AbortSignal) => Promise<CommitId>;
  readonly summarize: (
    request: SummaryRequest,
    commit: CommitId,
    signal: AbortSignal,
  ) => Promise<ProjectSummary>;
  /** How many summaries this worker makes at once; the others wait. */
  readonly limiter: Limiter;
  readonly heartbeatEveryMs?: number;
}

export function createSummaryActivities(deps: SummaryActivityDeps) {
  return {
    /** Looks at the project's main, and makes its summary unless there is one already. */
    updateSummary: async (request: SummaryRequest): Promise<UpdatedSummary['kind']> => {
      const context = Context.current();
      const { cancellationSignal: signal, log } = context;
      const fields = { org_id: request.orgId, project_id: request.projectId };
      const { clock, store, tracer } = deps;
      // What reads files takes the activity's own signal, which is the one passed below.
      const update: UpdateSummaryDeps = {
        ...{ clock, store, tracer },
        readMain: (project) => deps.readMain(project, signal),
        summarize: (project, commit) => deps.summarize(project, commit, signal),
      };
      // Heartbeats let Temporal notice a lost worker, and deliver cancellation.
      const heartbeat = setInterval(() => {
        context.heartbeat();
      }, deps.heartbeatEveryMs ?? 10_000);
      try {
        const updated = await deps.limiter.run(
          () => updateProjectSummary(update, request, signal),
          signal,
        );
        log.info('repository summary looked at', { ...fields, ...updated });
        return updated.kind;
      } catch (error) {
        // Operators alert on this repeating for one project.
        log.warn('repository summary failed', { ...fields, attempt: context.info.attempt });
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
}

export type SummaryActivities = ReturnType<typeof createSummaryActivities>;
