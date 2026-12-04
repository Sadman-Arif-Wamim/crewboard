import type { DomainError, TicketId } from '@crewboard/kernel';
import type { TicketStatus } from './ticket.ts';

/** The name of a transition on an existing ticket. */
export type TransitionName =
  | 'markReady'
  | 'startWork'
  | 'submitForQa'
  | 'passQa'
  | 'failQa'
  | 'approve'
  | 'requestChanges'
  | 'block'
  | 'unblock';

/** The transition is not allowed from the ticket's current state. */
export interface InvalidTransition extends DomainError<'InvalidTransition'> {
  readonly ticketId: TicketId;
  readonly from: TicketStatus;
  readonly transition: TransitionName;
}

/** Work cannot start while some of the ticket's blockers are not done. */
export interface BlockersNotDone extends DomainError<'BlockersNotDone'> {
  readonly ticketId: TicketId;
  readonly blockerIds: readonly TicketId[];
}

/** A ticket needs a title that is not blank. */
export type TitleRequired = DomainError<'TitleRequired'>;

/** Blocking a ticket needs a reason that is not blank. */
export interface BlockReasonRequired extends DomainError<'BlockReasonRequired'> {
  readonly ticketId: TicketId;
}
