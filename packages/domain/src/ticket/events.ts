import type { ProjectId, RunId, TicketId, UserId } from '@crewboard/kernel';
import type { TicketStatus } from './ticket.ts';

/**
 * One fact a transition records. The event store adds the envelope (ID, organization, sequence,
 * actor, trace). Payloads hold IDs only, never free text, so erasing personal data never means
 * rewriting history (ADR 0009).
 */
interface EventOf<Type extends string, Payload> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: Payload;
}

export type TicketCreated = EventOf<
  'TicketCreated',
  { readonly ticketId: TicketId; readonly projectId: ProjectId; readonly createdBy: UserId }
>;
export type TicketMarkedReady = EventOf<'TicketMarkedReady', { readonly ticketId: TicketId }>;
export type TicketStarted = EventOf<
  'TicketStarted',
  { readonly ticketId: TicketId; readonly runId: RunId }
>;
export type TicketSubmittedForQa = EventOf<
  'TicketSubmittedForQa',
  { readonly ticketId: TicketId; readonly runId: RunId }
>;
export type TicketPassedQa = EventOf<'TicketPassedQa', { readonly ticketId: TicketId }>;
export type TicketFailedQa = EventOf<
  'TicketFailedQa',
  { readonly ticketId: TicketId; readonly runId: RunId }
>;
export type TicketSubmittedForReview = EventOf<
  'TicketSubmittedForReview',
  { readonly ticketId: TicketId }
>;
export type TicketWorkResumed = EventOf<
  'TicketWorkResumed',
  { readonly ticketId: TicketId; readonly runId: RunId }
>;
export type TicketApproved = EventOf<
  'TicketApproved',
  { readonly ticketId: TicketId; readonly reviewerId: UserId }
>;
/** The ticket reached Done, whatever its pipeline: what its dependents wait for. */
export type TicketDone = EventOf<'TicketDone', { readonly ticketId: TicketId }>;
export type TicketMergeConflicted = EventOf<
  'TicketMergeConflicted',
  { readonly ticketId: TicketId; readonly runId: RunId }
>;
export type TicketChangesRequested = EventOf<
  'TicketChangesRequested',
  { readonly ticketId: TicketId; readonly runId: RunId }
>;
export type TicketBlocked = EventOf<
  'TicketBlocked',
  { readonly ticketId: TicketId; readonly from: TicketStatus }
>;
export type TicketUnblocked = EventOf<'TicketUnblocked', { readonly ticketId: TicketId }>;

/** Every event a ticket transition can record. */
export type TicketEvent =
  | TicketCreated
  | TicketMarkedReady
  | TicketStarted
  | TicketSubmittedForQa
  | TicketPassedQa
  | TicketFailedQa
  | TicketSubmittedForReview
  | TicketWorkResumed
  | TicketApproved
  | TicketDone
  | TicketMergeConflicted
  | TicketChangesRequested
  | TicketBlocked
  | TicketUnblocked;
