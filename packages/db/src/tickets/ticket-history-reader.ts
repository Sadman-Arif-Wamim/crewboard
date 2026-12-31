import { projectNotFound, ticketNotFound, type TicketHistoryReader } from '@crewboard/app';
import type { EventCatalogue } from '@crewboard/domain';
import { err, ok, type CancellationSignal, type OrgId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import { readEventOrUnknown, type EventStore } from '../events/event-store.ts';
import { nullableStringField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { oneTicketSql } from './ticket-reader.ts';

const eventColumns = 'id, seq, type, version, occurred_at, actor, trace_id, payload';

// `payload ? 'ticket_id'` repeats the index's predicate, so the planner can use the partial
// index. Two statements rather than `$3 IS NULL OR seq < $3`: each is one range of the index.
/** The newest events of the ticket in $2. */
export const historyFirstPageSql = `SELECT ${eventColumns} FROM events
WHERE org_id = $1 AND payload ? 'ticket_id' AND payload->>'ticket_id' = $2
ORDER BY seq DESC LIMIT $3`;
/** The ticket's events before seq $3. */
export const historyNextPageSql = `SELECT ${eventColumns} FROM events
WHERE org_id = $1 AND payload ? 'ticket_id' AND payload->>'ticket_id' = $2 AND seq < $3
ORDER BY seq DESC LIMIT $4`;

/**
 * The Postgres `TicketHistoryReader`. Each call is one read-only REPEATABLE READ transaction, so
 * the ticket, its events and the event log position come from the same snapshot (ADR 0024).
 */
export function createTicketHistoryReader(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** Every event type, with its upcasters, so old events read as their latest version. */
  readonly catalogue: EventCatalogue;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): TicketHistoryReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const inSnapshot = <T>(
    orgId: OrgId,
    signal: CancellationSignal,
    work: (transaction: OrgTransaction) => Promise<T>,
  ): Promise<T> =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(deps.pool, orgId, work, {
        signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
        access: 'snapshot',
      }),
    );
  return {
    read: (orgId, projectId, ticketId, { beforeSeq, limit }, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        // The snapshot starts here, so the seq, the ticket and the page agree exactly.
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        const found = await runner.query(oneTicketSql, [orgId, projectId, ticketId]);
        const [row] = found.rows;
        if (row === undefined) {
          return err(projectNotFound);
        }
        if (nullableStringField(row, 'id') === null) {
          return err(ticketNotFound);
        }
        const page =
          beforeSeq === undefined
            ? await runner.query(historyFirstPageSql, [orgId, ticketId, limit])
            : await runner.query(historyNextPageSql, [orgId, ticketId, beforeSeq, limit]);
        return ok({
          // History is for people: an event of a newer release says only that something happened.
          events: page.rows.map((event) => readEventOrUnknown(deps.catalogue, event)),
          eventSeq,
        });
      }),
  };
}
