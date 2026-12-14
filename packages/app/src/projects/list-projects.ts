import type { Project } from '@crewboard/domain';
import type { CancellationSignal, OrgId, ProjectId } from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProjectReader } from './ports.ts';

/** The page length when a request names none. */
export const defaultProjectPageSize = 50;
/** The longest page of projects one request may ask for. */
export const maxProjectPageSize = 100;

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
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > maxProjectPageSize) {
      throw new RangeError(
        `Expected a page size from 1 to ${String(maxProjectPageSize)}, got ${String(input.limit)}.`,
      );
    }
    // One more than the page holds: if it comes back, another page follows, so the last page
    // never ends with a cursor to an empty one.
    const snapshot = await deps.reader.list(
      input.orgId,
      { afterId: input.afterId, limit: input.limit + 1 },
      signal,
    );
    const projects = snapshot.projects.slice(0, input.limit);
    const last = projects.at(-1);
    return snapshot.projects.length > input.limit && last !== undefined
      ? { projects, nextAfterId: last.id, eventSeq: snapshot.eventSeq }
      : { projects, eventSeq: snapshot.eventSeq };
  });
}
