import type { Project, RepositoryImport } from '@crewboard/domain';
import type { CancellationSignal, OrgId, ProjectId } from '@crewboard/kernel';
import { checkPageSize, pageOf } from '../paging.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProjectReader } from './ports.ts';

export interface ProjectPage {
  /** At most the requested number, in id order (ProjectSnapshot). */
  readonly projects: readonly Project[];
  /** Where the next page starts; absent on the last page. */
  readonly nextAfterId?: ProjectId;
  /** Those of the page's projects whose repository is ready, read with them. */
  readonly readyRepositories: ReadonlySet<ProjectId>;
  /** The latest import of each of the page's projects that has had one, read with them. */
  readonly latestImports: ReadonlyMap<ProjectId, RepositoryImport>;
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
    // Leaves out the extra row read only to learn whether a next page exists.
    const listed = new Set(items.map((project) => project.id));
    return {
      projects: items,
      ...next,
      readyRepositories: new Set([...snapshot.readyRepositories].filter((id) => listed.has(id))),
      latestImports: new Map([...snapshot.latestImports].filter(([id]) => listed.has(id))),
      eventSeq: snapshot.eventSeq,
    };
  });
}
