import {
  createTicket as decideCreateTicket,
  decideNewLabels,
  parseLabelName,
  type BlockerAdded,
  type DraftTicket,
  type InvalidLabel,
  type InvalidTicketText,
  type LabelLimitReached,
  type LabelName,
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
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { missingTicket, type TicketNotFound, type TicketStore } from './ports.ts';

export interface CreateTicketDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside a transaction of the organization the ticket is created in. */
  readonly store: TicketStore;
  readonly tracer: Tracer;
}

export interface CreatedTicket {
  readonly ticket: DraftTicket;
  /** In id order. */
  readonly blockerIds: readonly TicketId[];
  readonly labels: readonly LabelName[];
  /** The `seq` of the last event recorded with it: the write's consistency token. */
  readonly eventSeq: number;
}

export type CreateTicketFailure =
  InvalidTicketText | InvalidLabel | ProjectNotFound | TicketNotFound | LabelLimitReached;

/** The labels a person named, or the first that is not valid. */
function parseLabels(names: readonly string[]): Result<readonly LabelName[], InvalidLabel> {
  const labels: LabelName[] = [];
  for (const name of names) {
    const label = parseLabelName(name);
    if (!label.ok) {
      return label;
    }
    labels.push(label.value);
  }
  return ok(labels);
}

/** Creates a draft ticket in one of the organization's projects, as one of its members. */
export function createTicket(
  deps: CreateTicketDeps,
  input: {
    readonly projectId: ProjectId;
    readonly createdBy: UserId;
    readonly title: string;
    readonly description: string;
    readonly lane: string;
    /** None without them, as for blockers and labels. */
    readonly acceptanceCriteria?: readonly string[];
    readonly blockerIds?: readonly TicketId[];
    readonly labels?: readonly string[];
    /** The W3C trace ID of the request, recorded on the event. */
    readonly traceId: string;
  },
): Promise<Result<CreatedTicket, CreateTicketFailure>> {
  return inUseCaseSpan(deps.tracer, 'createTicket', async () => {
    const decision = decideCreateTicket(deps, input);
    if (!decision.ok) {
      return decision;
    }
    const { ticket, events } = decision.value;
    const named = parseLabels(input.labels ?? []);
    if (!named.ok) {
      return named;
    }
    const blockerIds = [...new Set(input.blockerIds)].toSorted();
    let labels: readonly LabelName[] = [];
    if (blockerIds.length > 0 || named.value.length > 0) {
      const links = await deps.store.lockLinks(input.projectId, blockerIds);
      if (!links.ok) {
        return links;
      }
      const missing = blockerIds.find((id) => !links.value.ticketIds.has(id));
      if (missing !== undefined) {
        return err(missingTicket(missing));
      }
      const decided = decideNewLabels(links.value.labels, named.value);
      if (!decided.ok) {
        return decided;
      }
      labels = decided.value;
    }
    // No cycle to check for (rule 5): nothing can wait for a ticket that has not been stored yet.
    const blockers = blockerIds.map((blockerId): BlockerAdded => ({
      type: 'BlockerAdded',
      version: 1,
      occurredAtEpochMs: ticket.createdAtEpochMs,
      payload: {
        ...{ projectId: input.projectId, ticketId: ticket.id, blockerId },
        changedBy: input.createdBy,
      },
    }));
    const recorded = await deps.store.create(
      { ticket, events },
      { blockers, labels },
      input.traceId,
    );
    if (!recorded.ok) {
      return recorded;
    }
    const { key, eventSeq } = recorded.value;
    return ok({ ticket: { ...ticket, key }, blockerIds, labels, eventSeq });
  });
}
