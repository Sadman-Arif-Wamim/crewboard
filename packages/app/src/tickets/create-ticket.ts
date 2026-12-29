import {
  createTicket as decideCreateTicket,
  type DraftTicket,
  type InvalidName,
  type InvalidTicketDescription,
  type UnknownLane,
} from '@crewboard/domain';
import {
  ok,
  type Clock,
  type IdGenerator,
  type ProjectId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { TicketStore } from './ports.ts';

export interface CreateTicketDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside a transaction of the organization the ticket is created in. */
  readonly store: TicketStore;
  readonly tracer: Tracer;
}

export interface CreatedTicket {
  readonly ticket: DraftTicket;
  /** The `seq` of its `ticket.created` event: the write's consistency token. */
  readonly eventSeq: number;
}

export type CreateTicketFailure =
  InvalidName | InvalidTicketDescription | UnknownLane | ProjectNotFound;

/** Creates a draft ticket in one of the organization's projects, as one of its members. */
export function createTicket(
  deps: CreateTicketDeps,
  input: {
    readonly projectId: ProjectId;
    readonly createdBy: UserId;
    readonly title: string;
    readonly description: string;
    readonly lane: string;
    /** The W3C trace ID of the request, recorded on the event. */
    readonly traceId: string;
  },
): Promise<Result<CreatedTicket, CreateTicketFailure>> {
  return inUseCaseSpan(deps.tracer, 'createTicket', async () => {
    const decision = decideCreateTicket(deps, input);
    if (!decision.ok) {
      return decision;
    }
    const recorded = await deps.store.create(decision.value, input.traceId);
    if (!recorded.ok) {
      return recorded;
    }
    const { key, eventSeq } = recorded.value;
    return ok({ ticket: { ...decision.value.ticket, key }, eventSeq });
  });
}
