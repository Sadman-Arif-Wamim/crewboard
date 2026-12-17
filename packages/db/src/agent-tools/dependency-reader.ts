import type { DependencyReader } from '@crewboard/app';
import { ticketColumns, ticketFrom } from '../tickets/ticket-reader.ts';
import { withAbortSignal } from '../abort-signal.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';

const columns = ticketColumns
  .split(', ')
  .map((column) => `t.${column}`)
  .join(', ');

/** The tickets $3 waits for: one range of ticket_blockers' primary key, then a ticket for each. */
const dependenciesSql = `SELECT ${columns}
FROM ticket_blockers AS b
JOIN tickets AS t ON t.org_id = b.org_id AND t.project_id = b.project_id AND t.id = b.blocker_id
WHERE b.org_id = $1 AND b.project_id = $2 AND b.ticket_id = $3
ORDER BY t.id`;

/** The Postgres `DependencyReader`: one read-only transaction of the organization per read. */
export function createDependencyReader(deps: {
  readonly pool: TransactionPool;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): DependencyReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  return {
    dependenciesOf: (orgId, projectId, ticketId, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          async (transaction) => {
            const found = await queryRunnerOf(transaction).query(dependenciesSql, [
              orgId,
              projectId,
              ticketId,
            ]);
            return found.rows.map((row) => {
              const { id, title, lane, status } = ticketFrom(row);
              return { id, title, lane, status };
            });
          },
          { signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]), access: 'snapshot' },
        ),
      ),
  };
}
