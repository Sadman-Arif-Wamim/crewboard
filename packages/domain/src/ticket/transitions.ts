import {
  RunId,
  TicketId,
  assertNever,
  err,
  ok,
  type Clock,
  type IdGenerator,
  type ProjectId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { InvalidName } from '../identity/errors.ts';
import type {
  BlockReasonRequired,
  BlockersNotDone,
  InvalidTicketDescription,
  InvalidTransition,
  TransitionName,
  UnknownLane,
} from './errors.ts';
import type { TicketEvent } from './events.ts';
import { parseLane, parseTicketDescription, parseTicketTitle } from './fields.ts';
import type { NewDraftTicket, NewReadyTicket } from './new-ticket.ts';
import {
  TicketStatus,
  type BlockedTicket,
  type DoneTicket,
  type InProgressTicket,
  type InQaTicket,
  type InReviewTicket,
  type ReadyTicket,
  type Ticket,
} from './ticket.ts';

/** The ports a transition may use: time and new identifiers, never read directly (rule 9). */
export interface TicketDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

/** What a transition decided: the ticket's new state and the events to record with it. */
export interface TicketDecision<T extends Ticket | NewDraftTicket | NewReadyTicket = Ticket> {
  readonly ticket: T;
  readonly events: readonly TicketEvent[];
}

function baseOf(
  ticket: Ticket,
): Pick<
  Ticket,
  'id' | 'key' | 'projectId' | 'title' | 'description' | 'lane' | 'createdAtEpochMs'
> {
  return {
    id: ticket.id,
    key: ticket.key,
    projectId: ticket.projectId,
    title: ticket.title,
    description: ticket.description,
    lane: ticket.lane,
    createdAtEpochMs: ticket.createdAtEpochMs,
  };
}

function invalidTransition(ticket: Ticket, transition: TransitionName): InvalidTransition {
  return {
    code: 'InvalidTransition',
    message: `Cannot ${transition} a ticket that is ${ticket.status}.`,
    ticketId: ticket.id,
    from: ticket.status,
    transition,
  };
}

/** Creates a draft ticket with a new ID, from what a person typed. Storing it gives it its key. */
export function createTicket(
  deps: TicketDeps,
  input: {
    readonly projectId: ProjectId;
    readonly createdBy: UserId;
    readonly title: string;
    readonly description: string;
    readonly lane: string;
  },
): Result<TicketDecision<NewDraftTicket>, InvalidName | InvalidTicketDescription | UnknownLane> {
  const title = parseTicketTitle(input.title);
  if (!title.ok) {
    return title;
  }
  const description = parseTicketDescription(input.description);
  if (!description.ok) {
    return description;
  }
  const lane = parseLane(input.lane);
  if (!lane.ok) {
    return lane;
  }
  const now = deps.clock.nowEpochMs();
  const id = TicketId.generate(deps.ids);
  return ok({
    ticket: {
      status: TicketStatus.Draft,
      id,
      projectId: input.projectId,
      title: title.value,
      description: description.value,
      lane: lane.value,
      createdAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketCreated',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: id, projectId: input.projectId, createdBy: input.createdBy },
      },
    ],
  });
}

function markedReady(ticketId: TicketId, occurredAtEpochMs: number): TicketEvent {
  return { type: 'TicketMarkedReady', version: 1, occurredAtEpochMs, payload: { ticketId } };
}

/** Moves a draft to Ready, so it can start once its blockers are done. */
export function markReady(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<ReadyTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.Draft) {
    return err(invalidTransition(ticket, 'markReady'));
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    ticket: { ...baseOf(ticket), status: TicketStatus.Ready, readyAtEpochMs: now },
    events: [markedReady(ticket.id, now)],
  });
}

/** Moves a draft that is stored in the same transaction to Ready, as approving a plan does. */
export function markNewReady(
  deps: Pick<TicketDeps, 'clock'>,
  ticket: NewDraftTicket,
): TicketDecision<NewReadyTicket> {
  const now = deps.clock.nowEpochMs();
  return {
    ticket: { ...ticket, status: TicketStatus.Ready, readyAtEpochMs: now },
    events: [markedReady(ticket.id, now)],
  };
}

/**
 * Starts a new build run on a Ready ticket. The caller passes the ticket's blockers that are not
 * yet done, as found in the dependency graph; work starts only when there are none.
 */
export function startWork(
  deps: TicketDeps,
  ticket: Ticket,
  input: { readonly unfinishedBlockerIds: readonly TicketId[] },
): Result<TicketDecision<InProgressTicket>, InvalidTransition | BlockersNotDone> {
  if (ticket.status !== TicketStatus.Ready) {
    return err(invalidTransition(ticket, 'startWork'));
  }
  if (input.unfinishedBlockerIds.length > 0) {
    return err({
      code: 'BlockersNotDone',
      message: `Ticket ${ticket.id} has ${String(input.unfinishedBlockerIds.length)} blocker(s) that are not done.`,
      ticketId: ticket.id,
      blockerIds: input.unfinishedBlockerIds,
    });
  }
  const now = deps.clock.nowEpochMs();
  const runId = RunId.generate(deps.ids);
  return ok({
    ticket: {
      ...baseOf(ticket),
      status: TicketStatus.InProgress,
      runId,
      startedAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketStarted',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, runId },
      },
    ],
  });
}

/** Hands built work to a new QA run. */
export function submitForQa(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InQaTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InProgress) {
    return err(invalidTransition(ticket, 'submitForQa'));
  }
  const now = deps.clock.nowEpochMs();
  const runId = RunId.generate(deps.ids);
  return ok({
    ticket: { ...baseOf(ticket), status: TicketStatus.InQa, runId, qaStartedAtEpochMs: now },
    events: [
      {
        type: 'TicketSubmittedForQa',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, runId },
      },
    ],
  });
}

/** Records that QA passed, so the ticket waits for a person's review. */
export function passQa(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InReviewTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InQa) {
    return err(invalidTransition(ticket, 'passQa'));
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    ticket: { ...baseOf(ticket), status: TicketStatus.InReview, reviewRequestedAtEpochMs: now },
    events: [
      {
        type: 'TicketPassedQa',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id },
      },
    ],
  });
}

/** Records that QA failed and sends the ticket back to a new build run. */
export function failQa(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InProgressTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InQa) {
    return err(invalidTransition(ticket, 'failQa'));
  }
  const now = deps.clock.nowEpochMs();
  const runId = RunId.generate(deps.ids);
  return ok({
    ticket: {
      ...baseOf(ticket),
      status: TicketStatus.InProgress,
      runId,
      startedAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketFailedQa',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, runId },
      },
    ],
  });
}

/**
 * Asks a person to review built work directly, for a pipeline whose next stage is a person's
 * without a QA stage between.
 */
export function submitForReview(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InReviewTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InProgress) {
    return err(invalidTransition(ticket, 'submitForReview'));
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    ticket: { ...baseOf(ticket), status: TicketStatus.InReview, reviewRequestedAtEpochMs: now },
    events: [
      {
        type: 'TicketSubmittedForReview',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id },
      },
    ],
  });
}

/**
 * Starts a new build run on work that passed its check or review, for a pipeline with a build
 * stage after that one. Unlike `failQa` and `requestChanges`, nothing was sent back.
 */
export function resumeWork(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InProgressTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InQa && ticket.status !== TicketStatus.InReview) {
    return err(invalidTransition(ticket, 'resumeWork'));
  }
  const now = deps.clock.nowEpochMs();
  const runId = RunId.generate(deps.ids);
  return ok({
    ticket: {
      ...baseOf(ticket),
      status: TicketStatus.InProgress,
      runId,
      startedAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketWorkResumed',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, runId },
      },
    ],
  });
}

/**
 * Records a person's approval, which finishes the ticket. Checking that the reviewer is a
 * signed-in person, not an agent or an API token (rule 10), is the caller's job.
 */
export function approve(
  deps: TicketDeps,
  ticket: Ticket,
  input: { readonly reviewerId: UserId },
): Result<TicketDecision<DoneTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InReview) {
    return err(invalidTransition(ticket, 'approve'));
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    ticket: {
      ...baseOf(ticket),
      status: TicketStatus.Done,
      approvedBy: input.reviewerId,
      doneAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketApproved',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, reviewerId: input.reviewerId },
      },
      {
        type: 'TicketDone',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id },
      },
    ],
  });
}

/** Records a reviewer's request for changes and sends the ticket back to a new build run. */
export function requestChanges(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InProgressTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InReview) {
    return err(invalidTransition(ticket, 'requestChanges'));
  }
  const now = deps.clock.nowEpochMs();
  const runId = RunId.generate(deps.ids);
  return ok({
    ticket: {
      ...baseOf(ticket),
      status: TicketStatus.InProgress,
      runId,
      startedAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketChangesRequested',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, runId },
      },
    ],
  });
}

/**
 * Sends approved work that conflicts with `main` back to a new build run. Nobody asked for changes:
 * `main` moved on, so the work has to be done again on top of it.
 */
export function returnForConflict(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<InProgressTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.InReview) {
    return err(invalidTransition(ticket, 'returnForConflict'));
  }
  const now = deps.clock.nowEpochMs();
  const runId = RunId.generate(deps.ids);
  return ok({
    ticket: {
      ...baseOf(ticket),
      status: TicketStatus.InProgress,
      runId,
      startedAtEpochMs: now,
    },
    events: [
      {
        type: 'TicketMergeConflicted',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, runId },
      },
    ],
  });
}

function canBlock(ticket: Ticket): boolean {
  switch (ticket.status) {
    case TicketStatus.Ready:
    case TicketStatus.InProgress:
    case TicketStatus.InQa:
    case TicketStatus.InReview:
      return true;
    case TicketStatus.Draft:
    case TicketStatus.Done:
    case TicketStatus.Blocked:
      return false;
    default:
      return assertNever(ticket);
  }
}

/** Stops a ticket that is ready or under way, for a stated reason; any run in flight is abandoned. */
export function block(
  deps: TicketDeps,
  ticket: Ticket,
  input: { readonly reason: string },
): Result<TicketDecision<BlockedTicket>, InvalidTransition | BlockReasonRequired> {
  if (!canBlock(ticket)) {
    return err(invalidTransition(ticket, 'block'));
  }
  const reason = input.reason.trim();
  if (reason === '') {
    return err({
      code: 'BlockReasonRequired',
      message: 'Blocking a ticket needs a reason.',
      ticketId: ticket.id,
    });
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    ticket: { ...baseOf(ticket), status: TicketStatus.Blocked, reason, blockedAtEpochMs: now },
    events: [
      {
        type: 'TicketBlocked',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id, from: ticket.status },
      },
    ],
  });
}

/** Returns a blocked ticket to Ready; it starts over with a new run when work resumes. */
export function unblock(
  deps: TicketDeps,
  ticket: Ticket,
): Result<TicketDecision<ReadyTicket>, InvalidTransition> {
  if (ticket.status !== TicketStatus.Blocked) {
    return err(invalidTransition(ticket, 'unblock'));
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    ticket: { ...baseOf(ticket), status: TicketStatus.Ready, readyAtEpochMs: now },
    events: [
      {
        type: 'TicketUnblocked',
        version: 1,
        occurredAtEpochMs: now,
        payload: { ticketId: ticket.id },
      },
    ],
  });
}
