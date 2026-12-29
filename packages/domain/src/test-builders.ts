import { ProjectId, UserId, assertNever, type Result } from '@crewboard/kernel';
import { parseProjectKey } from './project/project.ts';
import { ticketKey, type TicketKey } from './ticket/ticket-key.ts';
import type { NewDraftTicket, NewReadyTicket } from './ticket/new-ticket.ts';
import { TicketStatus, type Ticket } from './ticket/ticket.ts';
import {
  approve,
  block,
  createTicket,
  markReady,
  passQa,
  startWork,
  submitForQa,
  type TicketDecision,
  type TicketDeps,
} from './ticket/transitions.ts';

function unwrap<T extends Ticket | NewDraftTicket | NewReadyTicket>(
  result: Result<TicketDecision<T>, unknown>,
): T {
  if (!result.ok) {
    throw new Error(`A builder transition failed: ${JSON.stringify(result.error)}`);
  }
  return result.value.ticket;
}

/** The key of the ticket with this number in an example project. */
export function aTicketKey(number = 1): TicketKey {
  const project = parseProjectKey('EXAMPLE');
  if (!project.ok) {
    throw new Error(project.error.message);
  }
  return ticketKey(project.value, number);
}

/** Builds a ticket in the given state by running the real transitions, so it is always valid. */
export function aTicketIn(deps: TicketDeps, status: TicketStatus): Ticket {
  const created = unwrap(
    createTicket(deps, {
      projectId: ProjectId.generate(deps.ids),
      createdBy: UserId.generate(deps.ids),
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200 while the server runs.',
      lane: 'backend',
    }),
  );
  const draft = { ...created, key: aTicketKey() };
  const ready = (): Ticket => unwrap(markReady(deps, draft));
  const inProgress = (): Ticket => unwrap(startWork(deps, ready(), { unfinishedBlockerIds: [] }));
  const inQa = (): Ticket => unwrap(submitForQa(deps, inProgress()));
  const inReview = (): Ticket => unwrap(passQa(deps, inQa()));
  switch (status) {
    case TicketStatus.Draft:
      return draft;
    case TicketStatus.Ready:
      return ready();
    case TicketStatus.InProgress:
      return inProgress();
    case TicketStatus.InQa:
      return inQa();
    case TicketStatus.InReview:
      return inReview();
    case TicketStatus.Done:
      return unwrap(approve(deps, inReview(), { reviewerId: UserId.generate(deps.ids) }));
    case TicketStatus.Blocked:
      return unwrap(block(deps, ready(), { reason: 'Waiting for the design review' }));
    default:
      return assertNever(status);
  }
}
