import {
  map,
  type CancellationSignal,
  type OrgId,
  type ProjectId,
  type Result,
  type TicketId,
} from '@crewboard/kernel';
import { checkPageSize } from '../paging.ts';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { HistoryEvent, TicketHistoryReader, TicketNotFound } from './ports.ts';

export interface ReadTicketHistoryDeps {
  readonly reader: TicketHistoryReader;
  readonly tracer: Tracer;
}

export interface TicketHistoryPage {
  /** At most the requested number, newest first. */
  readonly events: readonly HistoryEvent[];
  /** Where the next, older page starts: before this `seq`. Absent on the last page. */
  readonly nextBeforeSeq?: number;
  /** The organization's event log position the page was read at. */
  readonly eventSeq: number;
}

/**
 * One page of a ticket's history, newest first, as a member of its organization. It reads one
 * event more than it returns, so the last page never ends with a cursor to an empty one.
 */
export function readTicketHistory(
  deps: ReadTicketHistoryDeps,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly beforeSeq: number | undefined;
    readonly limit: number;
  },
  signal: CancellationSignal,
): Promise<Result<TicketHistoryPage, ProjectNotFound | TicketNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readTicketHistory', async () => {
    checkPageSize(input.limit);
    const snapshot = await deps.reader.read(
      input.orgId,
      input.projectId,
      input.ticketId,
      { beforeSeq: input.beforeSeq, limit: input.limit + 1 },
      signal,
    );
    return map(snapshot, ({ events, eventSeq }) => {
      const page = events.slice(0, input.limit);
      const last = page.at(-1);
      return events.length > input.limit && last !== undefined
        ? { events: page, nextBeforeSeq: last.seq, eventSeq }
        : { events: page, eventSeq };
    });
  });
}
