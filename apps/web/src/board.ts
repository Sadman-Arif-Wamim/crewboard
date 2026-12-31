import { ticketStatuses, type TicketStatus } from '@crewboard/sdk';
import { queryOptions } from '@tanstack/react-query';
import type { Api, Ticket } from './api.ts';
import type { TicketsSnapshot } from './live-board.ts';
import { visibleText } from './review.ts';
import { waitingWords } from './run-view.ts';

export function ticketsQueryKey(organizationId: string, projectId: string) {
  return ['tickets', organizationId, projectId] as const;
}

/**
 * Every ticket of a project, for its board. The cache holds the snapshot with its seq; those who
 * read the query see the tickets. The live feed keeps it current (use-live-board.ts), and its
 * reads must run one at a time, so the query never reads again by itself.
 */
export function ticketsQuery(api: Api, organizationId: string, projectId: string) {
  return queryOptions({
    queryKey: ticketsQueryKey(organizationId, projectId),
    queryFn: (): Promise<TicketsSnapshot> => api.tickets(organizationId, projectId),
    select: (snapshot) => snapshot.tickets,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** The colour of a column's dot. Its name always says the state too. */
export type ColumnTone = 'muted' | 'info' | 'acc' | 'warn' | 'ok' | 'bad';

/** Each state's name and tone, as the board's columns and the ticket panel show it. */
export const statusLooks = {
  draft: { name: 'Draft', tone: 'muted' },
  ready: { name: 'Ready', tone: 'info' },
  in_progress: { name: 'In progress', tone: 'acc' },
  in_qa: { name: 'In QA', tone: 'acc' },
  in_review: { name: 'In review', tone: 'warn' },
  done: { name: 'Done', tone: 'ok' },
  blocked: { name: 'Blocked', tone: 'bad' },
} as const satisfies Record<TicketStatus, { name: string; tone: ColumnTone }>;

export interface BoardCard {
  readonly id: string;
  /** What people call the ticket, such as DEMO-12. */
  readonly key: string;
  readonly title: string;
  readonly lane: Ticket['lane'];
  readonly labels: readonly string[];
  /** How many of its blockers are not done yet. */
  readonly openBlockers: number;
  /** The run working on it now, as the card names it, if one is. */
  readonly run: string | undefined;
  /** What that run waits for before an agent can work, if it waits. */
  readonly waiting: string | undefined;
  /** Why the ticket is blocked, cut to what fits a card; its panel says all of it. */
  readonly blockedBecause: string | undefined;
  /** It waits for a person's review: the board's one "needs you" accent. */
  readonly needsYou: boolean;
}

export interface BoardColumn {
  readonly status: TicketStatus;
  readonly name: string;
  readonly tone: ColumnTone;
  readonly cards: readonly BoardCard[];
}

/**
 * A run as a card names it: its kind, then the end of its ID. Run IDs are UUIDv7, whose first
 * characters are a timestamp, so runs started together differ only at the end.
 */
export function runLabel(ticket: Ticket): string | undefined {
  if (ticket.status === 'in_progress') {
    return `Build run · ${ticket.run_id.slice(-8)}`;
  }
  if (ticket.status === 'in_qa') {
    return `QA run · ${ticket.run_id.slice(-8)}`;
  }
  return undefined;
}

const maxReasonOnCard = 120;

/** The reason a blocked ticket's card shows, on one line and no longer than fits. */
export function shortReason(reason: string): string {
  const characters = Array.from(visibleText(reason).replace(/\s+/gu, ' ').trim());
  return characters.length <= maxReasonOnCard
    ? characters.join('')
    : `${characters
        .slice(0, maxReasonOnCard - 1)
        .join('')
        .trimEnd()}…`;
}

function waitingOf(ticket: Ticket): string | undefined {
  return (ticket.status === 'in_progress' || ticket.status === 'in_qa') && ticket.waiting !== null
    ? waitingWords(ticket.waiting.engines)
    : undefined;
}

/**
 * One column per ticket state, in the domain's order, each holding its tickets in the order
 * given. A state with no tickets still has its column. Tickets that `isShown` leaves out have no card,
 * and those that wait for them still say so.
 */
export function boardColumns(
  tickets: readonly Ticket[],
  isShown: (ticket: Ticket) => boolean = () => true,
): readonly BoardColumn[] {
  const statusById = new Map(tickets.map((ticket) => [ticket.id, ticket.status]));
  // A blocker the board doesn't know counts as open: the server is the one to say it is done.
  const openBlockersOf = (ticket: Ticket) =>
    ticket.blocker_ids.filter((id) => statusById.get(id) !== 'done').length;
  return ticketStatuses.map((status) => ({
    status,
    ...statusLooks[status],
    cards: tickets
      .filter((ticket) => ticket.status === status && isShown(ticket))
      .map((ticket) => ({
        id: ticket.id,
        key: ticket.key,
        title: ticket.title,
        lane: ticket.lane,
        labels: ticket.labels,
        openBlockers: openBlockersOf(ticket),
        run: runLabel(ticket),
        waiting: waitingOf(ticket),
        blockedBecause: ticket.status === 'blocked' ? shortReason(ticket.reason) : undefined,
        needsYou: ticket.status === 'in_review',
      })),
  }));
}

/** Where a card sits: its column's index and its index in that column. */
export interface CardPosition {
  readonly column: number;
  readonly card: number;
}

/** The first card on the board, if it has any. */
export function firstCard(columns: readonly BoardColumn[]): CardPosition | undefined {
  const column = columns.findIndex((candidate) => candidate.cards.length > 0);
  return column === -1 ? undefined : { column, card: 0 };
}

export function positionOf(
  columns: readonly BoardColumn[],
  ticketId: string,
): CardPosition | undefined {
  for (const [column, { cards }] of columns.entries()) {
    const card = cards.findIndex((candidate) => candidate.id === ticketId);
    if (card !== -1) {
      return { column, card };
    }
  }
  return undefined;
}

export function cardAt(
  columns: readonly BoardColumn[],
  { column, card }: CardPosition,
): BoardCard | undefined {
  return columns[column]?.cards[card];
}

/** The nearest column with cards, in the direction `step`, as a position at the given row. */
function neighbourColumn(
  columns: readonly BoardColumn[],
  at: CardPosition,
  step: 1 | -1,
): CardPosition | undefined {
  for (let column = at.column + step; column >= 0 && column < columns.length; column += step) {
    const count = columns[column]?.cards.length ?? 0;
    if (count > 0) {
      return { column, card: Math.min(at.card, count - 1) };
    }
  }
  return undefined;
}

/**
 * Where a key moves focus from a card. The up and down arrows move within the column, Home and
 * End go to its first and last card, and the left and right arrows go to the nearest card in
 * the next column that has any, skipping empty ones. Undefined when the key moves nothing.
 */
export function nextCard(
  columns: readonly BoardColumn[],
  at: CardPosition,
  key: string,
): CardPosition | undefined {
  const count = columns[at.column]?.cards.length ?? 0;
  const within = (card: number) =>
    card >= 0 && card < count && card !== at.card ? { column: at.column, card } : undefined;
  switch (key) {
    case 'ArrowDown':
      return within(at.card + 1);
    case 'ArrowUp':
      return within(at.card - 1);
    case 'Home':
      return within(0);
    case 'End':
      return within(count - 1);
    case 'ArrowRight':
      return neighbourColumn(columns, at, 1);
    case 'ArrowLeft':
      return neighbourColumn(columns, at, -1);
    default:
      return undefined;
  }
}
