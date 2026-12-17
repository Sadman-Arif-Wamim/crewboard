// Which tickets may start now (ADR 0034). The domain's ready set decides; this only loads the part of
// the project's graph that an event can have changed.
import {
  findReadyTickets,
  graphFromEdges,
  type DependencyEdges,
  type TicketStatus,
} from '@crewboard/domain';
import type { ProjectId, TicketId } from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';

/** Whose readiness an event can have changed: the ticket's own, or that of those waiting for it. */
export type ReadinessChange =
  | { readonly kind: 'ticket'; readonly ticketId: TicketId }
  | { readonly kind: 'dependents'; readonly ticketId: TicketId };

/** The tickets a change is about, everything each waits for, and the status of all of them. */
export interface Readiness {
  readonly candidateIds: readonly TicketId[];
  readonly edges: DependencyEdges;
  readonly statuses: ReadonlyMap<TicketId, TicketStatus>;
}

/** Reads a project's tickets inside one transaction of the organization that owns it. */
export interface ReadinessReader {
  readinessAfter(projectId: ProjectId, change: ReadinessChange): Promise<Readiness>;
}

/** The tickets `change` is about that are in the ready set, so their work may start. */
export function startableTickets(
  deps: { readonly reader: ReadinessReader; readonly tracer: Tracer },
  input: { readonly projectId: ProjectId; readonly change: ReadinessChange },
): Promise<readonly TicketId[]> {
  return inUseCaseSpan(deps.tracer, 'startableTickets', async () => {
    const { candidateIds, edges, statuses } = await deps.reader.readinessAfter(
      input.projectId,
      input.change,
    );
    const graph = graphFromEdges(edges);
    if (!graph.ok) {
      // Every stored edge passed the cycle check, so a cycle is a fault, not a refusal.
      throw new Error(graph.error.message);
    }
    // Blockers are loaded without what they wait for themselves, so only candidates are answered.
    const candidates = new Set(candidateIds);
    return findReadyTickets(graph.value, statuses).filter((id) => candidates.has(id));
  });
}
