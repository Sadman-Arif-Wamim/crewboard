import { summaryFormat, type CommitId, type ProjectSummary } from '@crewboard/domain';
import type { CancellationSignal, Clock, OrgId, ProjectId, Result } from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProjectNotFound } from './repository-ports.ts';
import type { MadeSummary, ProjectSummaryReader, ProjectSummaryStore } from './summary-ports.ts';

interface OfProject {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
}

export interface UpdateSummaryDeps {
  readonly clock: Clock;
  readonly store: ProjectSummaryStore;
  /** The commit of the project's main now. */
  readonly readMain: (project: OfProject, signal: CancellationSignal) => Promise<CommitId>;
  readonly summarize: (
    project: OfProject,
    commit: CommitId,
    signal: CancellationSignal,
  ) => Promise<ProjectSummary>;
  readonly tracer: Tracer;
}

export type UpdatedSummary =
  | { readonly kind: 'saved' | 'current'; readonly commit: CommitId }
  /** A newer release made the project's summary, and keeps it up to date. */
  | { readonly kind: 'newer_format' };

/** Losing this often in a row means that something else is wrong. */
const maxTries = 5;

/**
 * Makes the summary of a project's main, unless there is one already. The stored version is read
 * before main, and only that version is replaced: whoever read an older main loses, and looks again.
 */
export function updateProjectSummary(
  deps: UpdateSummaryDeps,
  project: OfProject,
  signal: CancellationSignal,
): Promise<UpdatedSummary> {
  return inUseCaseSpan(deps.tracer, 'updateProjectSummary', async () => {
    for (let tries = 0; tries < maxTries; tries += 1) {
      const stored = await deps.store.versionOf(project.orgId, project.projectId, signal);
      if (stored !== undefined && stored.format > summaryFormat) {
        return { kind: 'newer_format' };
      }
      const commit = await deps.readMain(project, signal);
      if (stored?.commit === commit && stored.format === summaryFormat) {
        return { kind: 'current', commit };
      }
      const summary = await deps.summarize(project, commit, signal);
      const { orgId, projectId } = project;
      const made = { orgId, projectId, commit, summary, format: summaryFormat };
      const madeAtEpochMs = deps.clock.nowEpochMs();
      if (await deps.store.save({ ...made, madeAtEpochMs }, stored, signal)) {
        return { kind: 'saved', commit };
      }
    }
    throw new Error('Others kept replacing the project’s summary.');
  });
}

/** A project's summary, for a member of its organization. Undefined while it has none. */
export function readProjectSummary(
  deps: { readonly reader: ProjectSummaryReader; readonly tracer: Tracer },
  { orgId, projectId }: OfProject,
  signal: CancellationSignal,
): Promise<Result<MadeSummary | undefined, ProjectNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readProjectSummary', () =>
    deps.reader.summaryOf(orgId, projectId, signal),
  );
}
