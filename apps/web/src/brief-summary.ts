// What the board says once every ticket an approved brief created is done.
import type { Brief, Ticket } from './api.ts';
import { laneOrder } from './briefs.ts';

export interface BriefSummary {
  readonly count: number;
  /** How many tickets each lane had, in lane order, without the lanes that had none. */
  readonly lanes: readonly { readonly lane: Ticket['lane']; readonly count: number }[];
  /** From the approval to the last ticket done. */
  readonly tookMs: number;
}

/**
 * The summary of a finished brief; undefined while any of its tickets is not done, or is not
 * among `tickets`.
 */
export function briefSummary(brief: Brief, tickets: readonly Ticket[]): BriefSummary | undefined {
  if (brief.status !== 'approved' || brief.ticket_ids.length === 0) {
    return undefined;
  }
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const done = brief.ticket_ids.flatMap((id) => {
    const ticket = byId.get(id);
    return ticket?.status === 'done' ? [ticket] : [];
  });
  if (done.length !== brief.ticket_ids.length) {
    return undefined;
  }
  const finishedAt = Math.max(...done.map((ticket) => Date.parse(ticket.done_at)));
  return {
    count: done.length,
    lanes: laneOrder.flatMap((lane) => {
      const count = done.filter((ticket) => ticket.lane === lane).length;
      return count === 0 ? [] : [{ lane, count }];
    }),
    tookMs: Math.max(0, finishedAt - Date.parse(brief.decided_at)),
  };
}

/** A length of time in its two largest units, such as `2 h 5 min`. */
export function durationWords(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) {
    return 'under a minute';
  }
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const parts =
    days > 0
      ? [`${String(days)} d`, hours % 24 === 0 ? '' : `${String(hours % 24)} h`]
      : [
          hours === 0 ? '' : `${String(hours)} h`,
          minutes % 60 === 0 ? '' : `${String(minutes % 60)} min`,
        ];
  return parts.filter((part) => part !== '').join(' ');
}

export function summaryWords({ count, lanes, tookMs }: BriefSummary): string {
  const tickets = count === 1 ? 'The ticket is done' : `All ${String(count)} tickets are done`;
  const byLane = lanes.map((entry) => `${String(entry.count)} ${entry.lane}`).join(', ');
  return `${tickets} (${byLane}), ${durationWords(tookMs)} after approval.`;
}
