import type { ReadinessReader } from '@crewboard/app';
import { TicketStatus } from '@crewboard/domain';
import type { TicketId } from '@crewboard/kernel';
import { stringField } from '../rows.ts';
import { blockersSql, ticketIdField } from '../tickets/ticket-reader.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';

/** The tickets that wait for $3. Exported for the integration test, which prints its query plan. */
export const dependentsSql = `SELECT ticket_id FROM ticket_blockers
WHERE org_id = $1 AND project_id = $2 AND blocker_id = $3 ORDER BY ticket_id`;

const statusesSql = `SELECT id, status FROM tickets
WHERE org_id = $1 AND project_id = $2 AND id = ANY($3::uuid[]) ORDER BY id`;

function statusField(row: unknown): TicketStatus {
  const stored = stringField(row, 'status');
  const status = Object.values(TicketStatus).find((known) => known === stored);
  if (status === undefined) {
    throw new Error('A stored ticket has an unknown status.');
  }
  return status;
}

/** The Postgres `ReadinessReader`, inside `transaction`: three queries, however many tickets. */
export function readinessReaderIn(transaction: OrgTransaction): ReadinessReader {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    readinessAfter: async (projectId, change) => {
      const candidateIds =
        change.kind === 'ticket'
          ? [change.ticketId]
          : (await runner.query(dependentsSql, [orgId, projectId, change.ticketId])).rows.map(
              (row) => ticketIdField(row, 'ticket_id'),
            );
      const edges = new Map<TicketId, Set<TicketId>>();
      const involved = new Set(candidateIds);
      for (const row of (await runner.query(blockersSql, [orgId, candidateIds])).rows) {
        const [ticketId, blockerId] = [
          ticketIdField(row, 'ticket_id'),
          ticketIdField(row, 'blocker_id'),
        ];
        edges.set(ticketId, (edges.get(ticketId) ?? new Set<TicketId>()).add(blockerId));
        involved.add(blockerId);
      }
      const found = await runner.query(statusesSql, [orgId, projectId, [...involved]]);
      const statuses = new Map(
        found.rows.map((row) => [ticketIdField(row, 'id'), statusField(row)] as const),
      );
      return { candidateIds, edges, statuses };
    },
  };
}
