import type { LockedTicket } from '@crewboard/app';
import type { OrgId, ProjectId, TicketId } from '@crewboard/kernel';
import type { QueryRunner } from '../transaction.ts';
import { labelsOf } from './label-rows.ts';
import { blockersOf, ticketColumnsOf, ticketFrom } from './ticket-reader.ts';

const ticketSql = `SELECT ${ticketColumnsOf('tickets')} FROM tickets
WHERE org_id = $1 AND project_id = $2 AND id = $3`;
/** Holds the ticket's row, and only that: the project's key is read in the select list. */
const lockTicketSql = `${ticketSql} FOR UPDATE`;

/** A ticket with its blockers and labels; undefined if the project has none such. */
export async function linkedTicketIn(
  runner: QueryRunner,
  orgId: OrgId,
  projectId: ProjectId,
  ticketId: TicketId,
  options: { readonly lock: boolean } = { lock: false },
): Promise<LockedTicket | undefined> {
  const sql = options.lock ? lockTicketSql : ticketSql;
  const [row] = (await runner.query(sql, [orgId, projectId, ticketId])).rows;
  if (row === undefined) {
    return undefined;
  }
  const blockers = await blockersOf(runner, orgId, [ticketId]);
  const labels = await labelsOf(runner, orgId, [ticketId]);
  return {
    ticket: ticketFrom(row),
    blockerIds: blockers.get(ticketId) ?? [],
    labels: labels.get(ticketId) ?? [],
  };
}
