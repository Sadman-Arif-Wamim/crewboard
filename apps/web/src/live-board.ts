import type { TicketStatus } from '@crewboard/sdk';
import type { Ticket } from './api.ts';

/** A project's tickets, and the `Crewboard-Event-Seq` they were read at. */
export interface TicketsSnapshot {
  readonly tickets: readonly Ticket[];
  readonly seq: number;
}

/** A ticket read again: the ticket, or null if the project no longer has it. */
export interface TicketRead {
  readonly id: string;
  readonly ticket: Ticket | null;
}

/**
 * The snapshot with these reads applied: each ticket replaced where it was, removed if it is
 * gone, and new ones added in ID order, which is creation order, as the API lists them. The seq
 * stays: it is where the board was read whole, and the feed opened after it.
 */
export function withTickets(
  snapshot: TicketsSnapshot,
  reads: readonly TicketRead[],
): TicketsSnapshot {
  const byId = new Map(reads.map((read) => [read.id, read.ticket]));
  const kept = snapshot.tickets.flatMap((ticket) => {
    const read = byId.get(ticket.id);
    if (read === undefined) {
      return [ticket];
    }
    return read === null ? [] : [read];
  });
  const known = new Set(snapshot.tickets.map((ticket) => ticket.id));
  const added = reads.flatMap((read) =>
    read.ticket === null || known.has(read.id) ? [] : [read.ticket],
  );
  if (added.length === 0) {
    return { ...snapshot, tickets: kept };
  }
  const tickets = [...kept, ...added].toSorted((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  return { ...snapshot, tickets };
}

/** A card that changed column. */
export interface Move {
  readonly key: string;
  readonly title: string;
  readonly to: TicketStatus;
}

/** The tickets on both boards whose state differs, in the order of the newer board. */
export function movesBetween(before: readonly Ticket[], after: readonly Ticket[]): readonly Move[] {
  const statusBefore = new Map(before.map((ticket) => [ticket.id, ticket.status]));
  return after.flatMap((ticket) => {
    const was = statusBefore.get(ticket.id);
    return was === undefined || was === ticket.status
      ? []
      : [{ key: ticket.key, title: ticket.title, to: ticket.status }];
  });
}

/** Moves named one by one; more than this many are counted instead. */
export const maxMovesNamed = 3;

/**
 * What a screen reader hears about moves, or undefined when nothing moved. `columnName` names
 * a state as its column does.
 */
export function describeMoves(
  moves: readonly Move[],
  columnName: (status: TicketStatus) => string,
): string | undefined {
  if (moves.length === 0) {
    return undefined;
  }
  if (moves.length > maxMovesNamed) {
    return `${String(moves.length)} tickets moved.`;
  }
  return moves
    .map((move) => `${move.key} “${move.title}” moved to ${columnName(move.to)}.`)
    .join(' ');
}
