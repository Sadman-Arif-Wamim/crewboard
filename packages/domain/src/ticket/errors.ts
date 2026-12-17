import type { DomainError, TicketId } from '@crewboard/kernel';
import type { TicketStatus } from './ticket.ts';

/** The name of a transition on an existing ticket. */
export type TransitionName =
  | 'markReady'
  | 'startWork'
  | 'submitForQa'
  | 'passQa'
  | 'failQa'
  | 'submitForReview'
  | 'resumeWork'
  | 'approve'
  | 'requestChanges'
  | 'returnForConflict'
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

/** The request names a lane that crewboard does not have. */
export type UnknownLane = DomainError<'UnknownLane'>;

/** The description is too long, or holds control characters other than tabs and line breaks. */
export type InvalidTicketDescription = DomainError<'InvalidTicketDescription'>;

/** Blocking a ticket needs a reason that is not blank. */
export interface BlockReasonRequired extends DomainError<'BlockReasonRequired'> {
  readonly ticketId: TicketId;
}
