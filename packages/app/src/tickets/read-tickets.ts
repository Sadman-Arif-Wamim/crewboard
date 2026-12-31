import type { Ticket } from '@crewboard/domain';
import {
  map,
  type CancellationSignal,
  type OrgId,
  type ProjectId,
  type Result,
  type TicketId,
} from '@crewboard/kernel';
import { checkPageSize, pageOf } from '../paging.ts';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type {
  BlockerLists,
  FoundTicket,
  LabelLists,
  TicketNotFound,
  TicketReader,
  WaitingTickets,
} from './ports.ts';

export interface ReadTicketsDeps {
  readonly reader: TicketReader;
  readonly tracer: Tracer;
}

export interface TicketPage {
  /** At most the requested number, in id order (TicketSnapshot). */
  readonly tickets: readonly Ticket[];
  /** Where the next page starts; absent on the last page. */
  readonly nextAfterId?: TicketId;
  /** What each ticket on the page waits for, read with it. */
  readonly blockers: BlockerLists;
  /** Each ticket's labels, read with it; it may name a ticket that is not on the page. */
  readonly labels: LabelLists;
  /** The tickets whose run waits for a runner; it may name one that is not on the page. */
  readonly waiting: WaitingTickets;
  /** The organization's event log position the page was read at (TicketSnapshot). */
  readonly eventSeq: number;
}

/** One page of a project's tickets, as a member of its organization. */
export function listTickets(
  deps: ReadTicketsDeps,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly afterId: TicketId | undefined;
    readonly limit: number;
  },
  signal: CancellationSignal,
): Promise<Result<TicketPage, ProjectNotFound>> {
  return inUseCaseSpan(deps.tracer, 'listTickets', async () => {
    checkPageSize(input.limit);
    const snapshot = await deps.reader.list(
      input.orgId,
      input.projectId,
      { afterId: input.afterId, limit: input.limit + 1 },
      signal,
    );
    return map(snapshot, ({ tickets, blockers, labels, waiting, eventSeq }) => {
      const { items, ...next } = pageOf(tickets, input.limit);
      // Leaves out the blockers of the extra row read only to learn whether a next page exists.
      const onPage = new Map(
        items.flatMap((ticket) => {
          const blockerIds = blockers.get(ticket.id);
          return blockerIds === undefined ? [] : [[ticket.id, blockerIds] as const];
        }),
      );
      return { tickets: items, ...next, blockers: onPage, labels, waiting, eventSeq };
    });
  });
}

/** One of a project's tickets, as a member of its organization. */
export function getTicket(
  deps: ReadTicketsDeps,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
  },
  signal: CancellationSignal,
): Promise<Result<FoundTicket, ProjectNotFound | TicketNotFound>> {
  return inUseCaseSpan(deps.tracer, 'getTicket', () =>
    deps.reader.get(input.orgId, input.projectId, input.ticketId, signal),
  );
}
