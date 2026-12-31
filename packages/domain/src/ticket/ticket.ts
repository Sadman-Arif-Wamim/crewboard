import type { ProjectId, RunId, TicketId, UserId } from '@crewboard/kernel';
import type { AcceptanceCriterion } from './acceptance-criteria.ts';
import type { Lane, TicketDescription, TicketTitle } from './fields.ts';
import type { TicketKey } from './ticket-key.ts';

/** Every state a ticket can be in. A ticket's status changes only through a transition. */
export const TicketStatus = {
  Draft: 'Draft',
  Ready: 'Ready',
  InProgress: 'InProgress',
  InQa: 'InQa',
  InReview: 'InReview',
  Done: 'Done',
  Blocked: 'Blocked',
} as const;

/** The name of a ticket state. */
export type TicketStatus = (typeof TicketStatus)[keyof typeof TicketStatus];

/**
 * The statuses each status can change to: every transition's, taken together. The database refuses
 * any other change (ADR 0033), and a test holds its trigger to this list.
 */
export const ticketStatusChanges: Readonly<Record<TicketStatus, readonly TicketStatus[]>> = {
  Draft: ['Ready'],
  Ready: ['InProgress', 'Blocked'],
  InProgress: ['InQa', 'InReview', 'Blocked'],
  InQa: ['InProgress', 'InReview', 'Blocked'],
  InReview: ['InProgress', 'Done', 'Blocked'],
  Done: [],
  Blocked: ['Ready'],
};

interface TicketBase {
  readonly id: TicketId;
  readonly key: TicketKey;
  readonly projectId: ProjectId;
  readonly title: TicketTitle;
  readonly description: TicketDescription;
  readonly lane: Lane;
  /** What must be true of the finished work, in order. It may be empty. */
  readonly acceptanceCriteria: readonly AcceptanceCriterion[];
  /** 1 for a new ticket, and one more with each edit of its text or, as a draft, its blockers. */
  readonly revision: number;
  readonly createdAtEpochMs: number;
}

/** Written but not yet ready to be worked on. */
export interface DraftTicket extends TicketBase {
  readonly status: typeof TicketStatus.Draft;
}

/** Ready to start once its blockers are done. */
export interface ReadyTicket extends TicketBase {
  readonly status: typeof TicketStatus.Ready;
  readonly readyAtEpochMs: number;
}

/** Being built by an agent run. */
export interface InProgressTicket extends TicketBase {
  readonly status: typeof TicketStatus.InProgress;
  readonly runId: RunId;
  readonly startedAtEpochMs: number;
}

/** Being checked by a QA run, which has its own run ID. */
export interface InQaTicket extends TicketBase {
  readonly status: typeof TicketStatus.InQa;
  readonly runId: RunId;
  readonly qaStartedAtEpochMs: number;
}

/** Waiting for a person to review it. */
export interface InReviewTicket extends TicketBase {
  readonly status: typeof TicketStatus.InReview;
  readonly reviewRequestedAtEpochMs: number;
}

/** Approved by a person. Final. */
export interface DoneTicket extends TicketBase {
  readonly status: typeof TicketStatus.Done;
  readonly approvedBy: UserId;
  readonly doneAtEpochMs: number;
}

/** Stopped for a stated reason until someone unblocks it. */
export interface BlockedTicket extends TicketBase {
  readonly status: typeof TicketStatus.Blocked;
  readonly reason: string;
  readonly blockedAtEpochMs: number;
}

/** A ticket in exactly one state, carrying only the data valid in that state. */
export type Ticket =
  | DraftTicket
  | ReadyTicket
  | InProgressTicket
  | InQaTicket
  | InReviewTicket
  | DoneTicket
  | BlockedTicket;
