// How a ticket's pipeline moves it (ADR 0033). The workflow says where the ticket should be next,
// and these use cases get it there through the domain's transitions, the only way a status changes
// (architecture rule 1). Temporal may deliver any step twice, so each one first looks whether the
// ticket is already where it should be, and then changes nothing.
import {
  abandonStageJob,
  approve,
  block,
  failQa,
  passQa,
  requestChanges,
  resumeWork,
  startWork,
  submitForQa,
  submitForReview,
  TicketStatus,
  type BlockersNotDone,
  type BlockReasonRequired,
  type InvalidTransition,
  type Ticket,
  type TicketDecision,
} from '@crewboard/domain';
import {
  assertNever,
  err,
  ok,
  type Clock,
  type IdGenerator,
  type ProjectId,
  type Result,
  type RunId,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import { closeOpenReview } from '../reviews/close-review.ts';
import { ticketNotFound, type TicketNotFound } from '../tickets/ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { PipelineStore, TicketMoved } from './ports.ts';

export interface PipelineDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside a transaction of the organization that owns the ticket. */
  readonly store: PipelineStore;
  readonly tracer: Tracer;
}

/** Which ticket a pipeline's step is about. */
export interface PipelineTicket {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  /** The W3C trace ID recorded on the step's events. */
  readonly traceId: string;
}

/** Where a ticket is in its pipeline: its status, and the run working on it, if one is. */
export interface TicketPosition {
  readonly status: TicketStatus;
  readonly runId: RunId | null;
}

/** What a stage does for its ticket, for each kind of stage a ticket waits in. */
export type PipelineRole = 'build' | 'qa' | 'human';

export type BlockFailure = InvalidTransition | BlockReasonRequired;

export type MoveFailure = TicketNotFound | TicketMoved | BlockersNotDone | InvalidTransition;

/** The longest reason a blocked ticket keeps. */
export const maxBlockReasonLength = 1_000;

const statusOfRole = {
  build: TicketStatus.InProgress,
  qa: TicketStatus.InQa,
  human: TicketStatus.InReview,
} as const satisfies Record<PipelineRole, TicketStatus>;

export function positionOf(ticket: Ticket): TicketPosition {
  return { status: ticket.status, runId: 'runId' in ticket ? ticket.runId : null };
}

/** Whether the ticket is at `position`, with the same run. */
export function isAt(ticket: Ticket, position: TicketPosition): boolean {
  const now = positionOf(ticket);
  return now.status === position.status && now.runId === position.runId;
}

export function ticketMoved(ticket: Ticket): TicketMoved {
  return {
    code: 'TicketMoved',
    message: `The ticket is ${ticket.status}, not where its pipeline left it.`,
  };
}

type HopFailure = TicketMoved | BlockersNotDone | InvalidTransition;

/** The next transition on the way from where the ticket is to a stage of `role`. */
async function nextHop(
  deps: PipelineDeps,
  ticket: Ticket,
  role: PipelineRole,
  sentBack: boolean,
): Promise<Result<TicketDecision, HopFailure>> {
  switch (ticket.status) {
    case TicketStatus.Ready:
      return startWork(deps, ticket, {
        unfinishedBlockerIds: await deps.store.unfinishedBlockerIds(ticket),
      });
    case TicketStatus.InProgress:
      return role === 'qa' ? submitForQa(deps, ticket) : submitForReview(deps, ticket);
    case TicketStatus.InQa:
      if (role === 'human') {
        return passQa(deps, ticket);
      }
      return sentBack ? failQa(deps, ticket) : resumeWork(deps, ticket);
    case TicketStatus.InReview:
      return sentBack ? requestChanges(deps, ticket) : resumeWork(deps, ticket);
    case TicketStatus.Draft:
    case TicketStatus.Done:
    case TicketStatus.Blocked:
      return err(ticketMoved(ticket));
    default:
      return assertNever(ticket);
  }
}

/**
 * Moves the ticket to a stage of `role` from where its pipeline left it, in one transaction,
 * however many transitions that takes: a pipeline whose first stage is QA starts work and submits
 * it at once. Safe to repeat: a ticket already in the stage's status stays as it is. Answers where
 * the ticket is now, whose run is the one to create the stage's jobs in.
 */
export function enterStage(
  deps: PipelineDeps,
  input: PipelineTicket & {
    readonly from: TicketPosition;
    readonly role: PipelineRole;
    /** The last stage found something wrong, so the work goes back rather than on. */
    readonly sentBack: boolean;
  },
): Promise<Result<TicketPosition, MoveFailure>> {
  return inUseCaseSpan(deps.tracer, 'enterStage', async () => {
    let ticket = await deps.store.lockTicket(input.projectId, input.ticketId);
    if (ticket === undefined) {
      return err(ticketNotFound);
    }
    const target = statusOfRole[input.role];
    if (ticket.status !== target && !isAt(ticket, input.from)) {
      return err(ticketMoved(ticket));
    }
    while (ticket.status !== target) {
      const hop: Result<TicketDecision, HopFailure> = await nextHop(
        deps,
        ticket,
        input.role,
        input.sentBack,
      );
      if (!hop.ok) {
        return hop;
      }
      await deps.store.saveTicket(hop.value, ticket.status, input.traceId);
      ticket = hop.value.ticket;
    }
    return ok(positionOf(ticket));
  });
}

/** Brings a locked ticket to review, whatever stage it left, so a person's approval can end it. */
export async function moveToReview(
  deps: PipelineDeps,
  ticket: Ticket,
  traceId: string,
): Promise<Result<Ticket, HopFailure>> {
  if (ticket.status === TicketStatus.InReview) {
    return ok(ticket);
  }
  const hop = await nextHop(deps, ticket, 'human', false);
  if (!hop.ok) {
    return hop;
  }
  await deps.store.saveTicket(hop.value, ticket.status, traceId);
  return ok(hop.value.ticket);
}

/**
 * Finishes a ticket whose stages have all passed, on the approval of `approvedBy`, the last person
 * who approved a stage. A pipeline that ends with an agent's stage passes through review first.
 * Safe to repeat.
 */
export function finishTicket(
  deps: PipelineDeps,
  input: PipelineTicket & { readonly from: TicketPosition; readonly approvedBy: UserId },
): Promise<Result<TicketPosition, MoveFailure>> {
  return inUseCaseSpan(deps.tracer, 'finishTicket', async () => {
    const ticket = await deps.store.lockTicket(input.projectId, input.ticketId);
    if (ticket === undefined) {
      return err(ticketNotFound);
    }
    if (ticket.status === TicketStatus.Done) {
      return ok(positionOf(ticket));
    }
    if (!isAt(ticket, input.from)) {
      return err(ticketMoved(ticket));
    }
    const review = await moveToReview(deps, ticket, input.traceId);
    if (!review.ok) {
      return review;
    }
    const approved = approve(deps, review.value, { reviewerId: input.approvedBy });
    if (!approved.ok) {
      return approved;
    }
    await deps.store.saveTicket(approved.value, review.value.status, input.traceId);
    return ok(positionOf(approved.value.ticket));
  });
}

/** The reason as one line of text, cut to what a ticket keeps: it may quote a repository's file. */
function reasonText(reason: string): string {
  return Array.from(reason, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : character;
  })
    .join('')
    .trim()
    .slice(0, maxBlockReasonLength);
}

/** Blocks a locked ticket for `reason`, and ends every job and review it still has open. */
export async function blockLockedTicket(
  deps: PipelineDeps,
  ticket: Ticket,
  input: { readonly reason: string; readonly traceId: string },
): Promise<Result<TicketPosition, BlockFailure>> {
  const blocked = block(deps, ticket, { reason: reasonText(input.reason) });
  if (!blocked.ok) {
    return blocked;
  }
  for (const open of await deps.store.lockOpenJobs(ticket.id)) {
    const { job, event } = abandonStageJob(open, deps.clock, 'superseded');
    await deps.store.saveAbandoned(job, event, input.traceId);
  }
  await closeOpenReview(deps, ticket.id, input.traceId);
  await deps.store.saveTicket(blocked.value, ticket.status, input.traceId);
  return ok(positionOf(blocked.value.ticket));
}

/**
 * Stops the ticket for `reason`, and ends every job it still has open, so no runner goes on working
 * on it. Safe to repeat: a ticket already blocked keeps the reason it has.
 */
export function blockTicket(
  deps: PipelineDeps,
  input: PipelineTicket & { readonly reason: string },
): Promise<Result<TicketPosition, TicketNotFound | BlockFailure>> {
  return inUseCaseSpan(deps.tracer, 'blockTicket', async () => {
    const ticket = await deps.store.lockTicket(input.projectId, input.ticketId);
    if (ticket === undefined) {
      return err(ticketNotFound);
    }
    if (ticket.status === TicketStatus.Blocked) {
      return ok(positionOf(ticket));
    }
    return blockLockedTicket(deps, ticket, input);
  });
}
