import type { TicketKeys, TicketName } from '@crewboard/app';
import { parseProjectKey, parseTicketTitle, ticketKey, type TicketKey } from '@crewboard/domain';
import { TicketId, type OrgId, type ProjectId, type Result } from '@crewboard/kernel';
import { integerField, stringField } from '../rows.ts';
import type { QueryRunner } from '../transaction.ts';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('A stored ticket or project does not parse.');
  }
  return result.value;
}

/** A stored ticket's key, from its `number` and its project's `project_key`. */
export function ticketKeyFrom(row: unknown): TicketKey {
  return ticketKey(
    parsed(parseProjectKey(stringField(row, 'project_key'))),
    integerField(row, 'number'),
  );
}

/** The names of the tickets in $2: one lookup by the primary key each, and their projects'. */
export const ticketNamesSql = `SELECT t.id, t.number, t.title, p.key AS project_key
FROM tickets AS t
JOIN projects AS p ON p.org_id = t.org_id AND p.id = t.project_id
WHERE t.org_id = $1 AND t.id = ANY($2::uuid[])`;

/** The names of those of `ticketIds` that the organization has. */
export async function ticketNamesOf(
  runner: QueryRunner,
  orgId: OrgId,
  ticketIds: readonly TicketId[],
): Promise<ReadonlyMap<TicketId, TicketName>> {
  if (ticketIds.length === 0) {
    return new Map();
  }
  const found = await runner.query(ticketNamesSql, [orgId, ticketIds]);
  return new Map(
    found.rows.map((row) => [
      parsed(TicketId.parse(stringField(row, 'id'))),
      { key: ticketKeyFrom(row), title: parsed(parseTicketTitle(stringField(row, 'title'))) },
    ]),
  );
}

/** The keys of those of `ticketIds` that the organization has. */
export async function ticketKeysOf(
  runner: QueryRunner,
  orgId: OrgId,
  ticketIds: readonly TicketId[],
): Promise<TicketKeys> {
  const names = await ticketNamesOf(runner, orgId, ticketIds);
  return new Map([...names].map(([id, { key }]) => [id, key]));
}

const knownTicketsSql = `SELECT id FROM tickets
WHERE org_id = $1 AND project_id = $2 AND id = ANY($3::uuid[]) ORDER BY id FOR KEY SHARE`;

/**
 * Those of `ticketIds` that are in the project, for a ticket that is to wait for them. Each is locked
 * as its foreign key would lock it, but now: later, the event log is locked already, and a move of one
 * of them takes the two the other way round.
 */
export async function knownTicketsOf(
  runner: QueryRunner,
  orgId: OrgId,
  projectId: ProjectId,
  ticketIds: readonly TicketId[],
): Promise<ReadonlySet<TicketId>> {
  const known = await runner.query(knownTicketsSql, [orgId, projectId, ticketIds]);
  return new Set(known.rows.map((row) => parsed(TicketId.parse(stringField(row, 'id')))));
}
