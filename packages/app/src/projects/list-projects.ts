import type { Project } from '@crewboard/domain';
import type { CancellationSignal, OrgId, ProjectId } from '@crewboard/kernel';
import { checkPageSize, pageOf } from '../paging.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProjectReader } from './ports.ts';

export interface ProjectPage {
  /** At most the requested number, in id order (ProjectSnapshot). */
  readonly projects: readonly Project[];
  /** Where the next page starts; absent on the last page. */
  readonly nextAfterId?: ProjectId;
  /** The organization's event log position the page was read at (ProjectSnapshot). */
  readonly eventSeq: number;
}

/** One page of the organization's projects, as one of its members. */
export function listProjects(
  deps: { readonly reader: ProjectReader; readonly tracer: Tracer },
  input: {
    readonly orgId: OrgId;
    readonly afterId: ProjectId | undefined;
    readonly limit: number;
  },
  signal: CancellationSignal,
): Promise<ProjectPage> {
  return inUseCaseSpan(deps.tracer, 'listProjects', async () => {
    checkPageSize(input.limit);
    const snapshot = await deps.reader.list(
      input.orgId,
      { afterId: input.afterId, limit: input.limit + 1 },
      signal,
    );
    const { items, ...next } = pageOf(snapshot.projects, input.limit);
    return { projects: items, ...next, eventSeq: snapshot.eventSeq };
  });
}
