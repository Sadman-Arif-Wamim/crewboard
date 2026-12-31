import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import type { Api, Ticket, TicketEvent } from './api.ts';
import type { NameOf } from './people.ts';

export function ticketQuery(api: Api, organizationId: string, projectId: string, ticketId: string) {
  return queryOptions({
    queryKey: ['ticket', organizationId, projectId, ticketId] as const,
    queryFn: () => api.ticket(organizationId, projectId, ticketId),
  });
}

/** A ticket's history, newest first, a page at a time: each next page holds older events. */
export function ticketHistoryQuery(
  api: Api,
  organizationId: string,
  projectId: string,
  ticketId: string,
) {
  return infiniteQueryOptions({
    queryKey: ['ticket-history', organizationId, projectId, ticketId] as const,
    queryFn: ({ pageParam }) => api.ticketHistory(organizationId, projectId, ticketId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });
}

/** A ticket this one is linked to: its ID, and the ticket itself if the board has it. */
export interface LinkedTicket {
  readonly id: string;
  readonly ticket: Ticket | undefined;
}

/** What `ticket` waits for, in the order the API sends them. */
export function blockersOf(ticket: Ticket, tickets: readonly Ticket[]): readonly LinkedTicket[] {
  return ticket.blocker_ids.map((id) => ({
    id,
    ticket: tickets.find((candidate) => candidate.id === id),
  }));
}

/** The tickets that wait for `ticketId`: those it blocks. */
export function dependentsOf(ticketId: string, tickets: readonly Ticket[]): readonly Ticket[] {
  return tickets.filter((candidate) => candidate.blocker_ids.includes(ticketId));
}

/** Who caused an event, as the history names them. Events hold IDs only; `nameOf` knows people. */
export function actorName(actor: TicketEvent['actor'], nameOf: NameOf): string {
  if (actor.kind === 'system') {
    return actor.component;
  }
  if (actor.kind === 'runner') {
    return 'A runner';
  }
  if (actor.kind === 'agent') {
    return 'An agent';
  }
  return nameOf(actor.user_id);
}

/** The names of an edited ticket's fields, as the event has them, in words. */
const fieldWords: Readonly<Record<string, string>> = { acceptance_criteria: 'acceptance criteria' };

/** `items` as a sentence lists them, such as “a, b and c”. */
export function listWords(items: readonly string[]): string {
  const [last = '', ...before] = items.toReversed();
  return before.length === 0 ? last : `${before.toReversed().join(', ')} and ${last}`;
}

/** What `ticket.edited` says changed. It never says what to: events hold no text. */
function editWords(event: TicketEvent): string {
  const fields = event.payload['fields'];
  const names = Array.isArray(fields)
    ? fields.filter((field) => typeof field === 'string').map((field) => fieldWords[field] ?? field)
    : [];
  return names.length === 0 ? 'Edited' : `Edited the ${listWords(names)}`;
}

/**
 * What has to happen before a ticket can start, in words, such as “DEMO-1 and DEMO-2 are done”.
 * Undefined when nothing holds it back.
 */
export function startsOnceWords(
  ticket: Pick<Ticket, 'blocker_ids'>,
  tickets: readonly Ticket[],
): string | undefined {
  const open = ticket.blocker_ids
    .map((id) => tickets.find((candidate) => candidate.id === id))
    .filter((blocker) => blocker?.status !== 'done');
  const known = open.flatMap((blocker) => (blocker === undefined ? [] : [blocker.key]));
  const unknown = open.length - known.length;
  const others =
    unknown === 1 ? 'a ticket not on this board' : `${String(unknown)} tickets not on this board`;
  const names = listWords([...known, ...(unknown === 0 ? [] : [others])]);
  return open.length === 0 ? undefined : `${names} ${open.length === 1 ? 'is' : 'are'} done`;
}

/** How the history names a ticket the board has, such as DEMO-3 “Set up the database”. */
function nameWords(ticket: Pick<Ticket, 'key' | 'title'> | undefined): string {
  return ticket === undefined ? 'a ticket not on this board' : `${ticket.key} “${ticket.title}”`;
}

/** The pipeline stage a stage-job event is about, as words. */
function stageOf(event: TicketEvent): string {
  const stage = event.payload['stage'];
  return typeof stage === 'string' ? `the ${stage} stage` : 'a stage';
}

/** The engine a runner picked a job up with, once claims recorded it. */
function engineOf(event: TicketEvent): string {
  const engine = event.payload['engine'];
  return typeof engine === 'string' ? ` with the ${engine} engine` : '';
}

/** The board's tool an agent's call was about, as words. */
function toolOf(event: TicketEvent): string {
  const tool = event.payload['tool'];
  return typeof tool === 'string' ? `the ${tool} tool` : 'a tool';
}

/**
 * What an event did, in words, by its stored type. Blockers are named by their keys and titles
 * when the board has them. A type this page doesn't know is shown by its name; an event the server
 * doesn't know, by nothing but that it happened (ADR 0059).
 */
export function eventWords(
  event: TicketEvent,
  ticketOf: (ticketId: string) => Pick<Ticket, 'key' | 'title'> | undefined,
) {
  // Left out for an event the server knows, and by servers of the release before.
  if (event.is_known === false) {
    return 'Something happened that this version can’t show';
  }
  const blockerId = event.payload['blocker_id'];
  const blocker = typeof blockerId === 'string' ? nameWords(ticketOf(blockerId)) : 'a ticket';
  switch (event.type) {
    case 'ticket.created':
      return 'Created';
    case 'ticket.edited':
      return editWords(event);
    case 'ticket.blocker_added':
      return `Now waits for ${blocker}`;
    case 'ticket.blocker_removed':
      return `No longer waits for ${blocker}`;
    case 'ticket.marked_ready':
      return 'Ready to start';
    case 'ticket.started':
      return 'Started';
    case 'ticket.submitted_for_qa':
      return 'Sent to QA';
    case 'ticket.passed_qa':
      return 'Passed QA';
    case 'ticket.failed_qa':
      return 'Sent back by QA';
    case 'ticket.submitted_for_review':
      return 'Sent for review';
    case 'ticket.work_resumed':
      return 'Back to work';
    case 'ticket.approved':
      return 'Approved';
    case 'ticket.done':
      return 'Done';
    case 'ticket.merged':
      return 'Merged into main';
    case 'ticket.merge_conflicted':
      return 'Sent back to build: the change conflicts with main';
    case 'ticket.changes_requested':
      return 'Changes asked for in review';
    case 'ticket.blocked':
      return 'Blocked';
    case 'ticket.unblocked':
      return 'Unblocked';
    case 'stage_job.queued':
      return `Waiting for a runner for ${stageOf(event)}`;
    case 'stage_job.abandoned':
      return event.payload['reason'] === 'lease_expired'
        ? `Lost the runner for ${stageOf(event)}`
        : `Stopped waiting for ${stageOf(event)}`;
    case 'stage_job.claimed':
      return `Picked up for ${stageOf(event)}${engineOf(event)}`;
    case 'stage_job.released':
      return `Put back in the queue for ${stageOf(event)}`;
    case 'stage_job.completed':
      return event.payload['outcome'] === 'succeeded'
        ? `Finished ${stageOf(event)}`
        : `Failed ${stageOf(event)}`;
    case 'tool_call.decided':
      return event.payload['decision'] === 'allowed'
        ? `Called ${toolOf(event)}`
        : `Was refused ${toolOf(event)}`;
    case 'artifact.attached':
      return 'Attached a document';
    case 'review.requested':
      return 'Asked for a review';
    case 'ticket.review_opened':
      return 'Waiting for a person to review the change';
    case 'ticket.review_decided':
      return event.payload['decision'] === 'approved' ? 'Approved the change' : 'Asked for changes';
    case 'ticket.review_closed':
      return 'Review closed without a decision';
    default:
      return event.type;
  }
}

/** When an event happened, for people: day, month, year and time, in their own time zone. */
export function formatWhen(
  iso: string,
  options: { readonly locale?: string; readonly timeZone?: string } = {},
): string {
  return new Intl.DateTimeFormat(options.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
  }).format(new Date(iso));
}

/** A run that worked the ticket, and the stage it first ran. */
export interface TicketRun {
  readonly id: string;
  readonly stage: string | undefined;
}

/**
 * The runs in the events loaded so far, newest first. Each links to the run view, which links every
 * attempt to its trace.
 */
export function runsOf(events: readonly TicketEvent[]): readonly TicketRun[] {
  const runs = new Map<string, TicketRun>();
  for (const { type, payload } of events) {
    if (type !== 'stage_job.queued') {
      continue;
    }
    const { run_id: id, stage } = payload as Readonly<Record<string, unknown>>;
    if (typeof id === 'string') {
      runs.set(id, { id, stage: typeof stage === 'string' ? stage : undefined });
    }
  }
  return [...runs.values()];
}

/** A moment in a ticket's life, for its details. */
export interface Milestone {
  readonly label: string;
  readonly at: string;
}

/** When the ticket was created, and when it reached the state it is in. */
export function milestonesOf(ticket: Ticket): readonly Milestone[] {
  const created = { label: 'Created', at: ticket.created_at };
  switch (ticket.status) {
    case 'draft':
      return [created];
    case 'ready':
      return [created, { label: 'Ready since', at: ticket.ready_at }];
    case 'in_progress':
      return [created, { label: 'Started', at: ticket.started_at }];
    case 'in_qa':
      return [created, { label: 'In QA since', at: ticket.qa_started_at }];
    case 'in_review':
      return [created, { label: 'In review since', at: ticket.review_requested_at }];
    case 'done':
      return [created, { label: 'Done', at: ticket.done_at }];
    case 'blocked':
      return [created, { label: 'Blocked since', at: ticket.blocked_at }];
  }
}
