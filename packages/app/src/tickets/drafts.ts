// What a person does to a ticket they wrote (ADR 0058): edit the draft, and mark it Ready.
import {
  blockersOf,
  editDraft as decideEditDraft,
  graphFromEdges,
  markDraftReady,
  type DraftEdit,
  type EditDraftRefusal,
  type InvalidTransition,
  type RepositoryNotReady,
  type TicketChanged,
} from '@crewboard/domain';
import {
  err,
  ok,
  type Clock,
  type IdGenerator,
  type ProjectId,
  type Result,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import { projectNotFound, type ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ChangedTicket, DraftStore } from './draft-ports.ts';
import { missingTicket, type TicketNotFound } from './ports.ts';

export interface DraftDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside a transaction of the organization that owns the project. */
  readonly store: DraftStore;
  readonly tracer: Tracer;
}

export type EditDraftFailure = EditDraftRefusal | ProjectNotFound | TicketNotFound;

/**
 * Replaces a draft's text and blockers, as a member of its organization. The project is locked first,
 * as for any change of its blockers (rule 5), then the ticket, so an edit and marking the ticket Ready
 * run one after the other. The second finds another revision, or no draft, and is refused.
 */
export function editDraft(
  deps: DraftDeps,
  input: DraftEdit & {
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    /** The W3C trace ID of the request, recorded on the events. */
    readonly traceId: string;
  },
): Promise<Result<ChangedTicket, EditDraftFailure>> {
  return inUseCaseSpan(deps.tracer, 'editDraft', async () => {
    const { projectId, ticketId } = input;
    const locked = await deps.store.lockForEdit(projectId, ticketId, input.blockerIds);
    if (!locked.ok) {
      return locked;
    }
    const { ticket, edges, known, labels } = locked.value;
    const graph = graphFromEdges(edges);
    if (!graph.ok) {
      // Every stored edge passed the check under this lock, so a cycle is a fault, not a refusal.
      throw new Error(graph.error.message);
    }
    const decision = decideEditDraft(deps, { ticket, graph: graph.value }, input);
    if (!decision.ok) {
      return decision;
    }
    if (decision.value.kind === 'unchanged') {
      const { blockerIds } = locked.value;
      return ok({ ticket, blockerIds, labels, eventSeq: await deps.store.latestEventSeq() });
    }
    // After the decision, so an edit that comes too late is told that first.
    const missing = input.blockerIds.find((id) => !known.has(id));
    if (missing !== undefined) {
      return err(missingTicket(missing));
    }
    const { eventSeq } = await deps.store.saveEdit(decision.value, input.traceId);
    return ok({
      ticket: decision.value.ticket,
      blockerIds: [...blockersOf(decision.value.graph, ticketId)].toSorted(),
      labels,
      eventSeq,
    });
  });
}

export type MarkReadyFailure =
  ProjectNotFound | TicketNotFound | RepositoryNotReady | InvalidTransition | TicketChanged;

/**
 * Marks a draft Ready, as a member of its organization. Its event is a planned ticket's, so it starts
 * the same way: at once, or once its blockers are done (ADR 0034). Refused until the project's
 * repository is ready, because the ticket's workflow starts from its `main`.
 */
export function markTicketReady(
  deps: DraftDeps,
  input: {
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly expectedRevision: number;
    readonly readiedBy: UserId;
    readonly traceId: string;
  },
): Promise<Result<ChangedTicket, MarkReadyFailure>> {
  return inUseCaseSpan(deps.tracer, 'markTicketReady', async () => {
    const isReady = await deps.store.repositoryReady(input.projectId);
    if (isReady === undefined) {
      return err(projectNotFound);
    }
    const locked = await deps.store.lockTicket(input.projectId, input.ticketId);
    if (!locked.ok) {
      return locked;
    }
    if (!isReady) {
      return err({
        code: 'RepositoryNotReady' as const,
        message: 'The project’s repository is not ready. Mark the ticket Ready once it is.',
      });
    }
    const decision = markDraftReady(deps, locked.value.ticket, input);
    if (!decision.ok) {
      return decision;
    }
    const { eventSeq } = await deps.store.saveReady(decision.value, input.readiedBy, input.traceId);
    return ok({ ...locked.value, ticket: decision.value.ticket, eventSeq });
  });
}
