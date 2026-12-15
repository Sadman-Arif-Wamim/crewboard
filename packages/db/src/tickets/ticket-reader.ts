import {
  projectNotFound,
  ticketNotFound,
  type BlockerLists,
  type TicketReader,
} from '@crewboard/app';
import {
  parseLane,
  parseTicketDescription,
  parseTicketTitle,
  TicketStatus,
  type DraftTicket,
} from '@crewboard/domain';
import {
  err,
  ok,
  ProjectId,
  TicketId,
  type CancellationSignal,
  type OrgId,
} from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { dateField, nullableStringField, stringField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type QueryRunner,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';

/** The columns `ticketFrom` reads. */
export const ticketColumns = 'id, project_id, title, description, lane, status, created_at';

// org_id is named as well as left to row-level security, so tenancy holds twice. Two statements
// rather than `$3 IS NULL OR id > $3`: each is one range of the (org_id, project_id, id) index.
/** The first page of a project's tickets. */
export const firstPageSql = `SELECT ${ticketColumns} FROM tickets
WHERE org_id = $1 AND project_id = $2 ORDER BY id LIMIT $3`;
/** A page after the ticket in $3. */
export const nextPageSql = `SELECT ${ticketColumns} FROM tickets
WHERE org_id = $1 AND project_id = $2 AND id > $3 ORDER BY id LIMIT $4`;

const projectSql = 'SELECT id FROM projects WHERE org_id = $1 AND id = $2';

/** What the tickets in $2 wait for: one range of the primary key per ticket. */
export const blockersSql = `SELECT ticket_id, blocker_id FROM ticket_blockers
WHERE org_id = $1 AND ticket_id = ANY($2::uuid[]) ORDER BY ticket_id, blocker_id`;

/**
 * One ticket, and whether its project exists, in one statement: no row means no such project,
 * and a row whose ticket columns are null means the project lacks the ticket.
 */
export const oneTicketSql = `SELECT
  t.id, t.project_id, t.title, t.description, t.lane, t.status, t.created_at
FROM projects AS p
LEFT JOIN tickets AS t ON t.org_id = p.org_id AND t.project_id = p.id AND t.id = $3
WHERE p.org_id = $1 AND p.id = $2`;

/**
 * A stored ticket. Only drafts can be stored until transitions are (architecture rule 1); the
 * columns holding each later state's data arrive with them, and so does reading those states.
 */
export function ticketFrom(row: unknown): DraftTicket {
  const status = stringField(row, 'status');
  if (status !== TicketStatus.Draft) {
    throw new Error(`A stored ticket is ${status}, which this version cannot read yet.`);
  }
  const id = TicketId.parse(stringField(row, 'id'));
  const projectId = ProjectId.parse(stringField(row, 'project_id'));
  const title = parseTicketTitle(stringField(row, 'title'));
  const description = parseTicketDescription(stringField(row, 'description'));
  const lane = parseLane(stringField(row, 'lane'));
  if (!id.ok || !projectId.ok || !title.ok || !description.ok || !lane.ok) {
    throw new Error('A stored ticket does not parse.');
  }
  return {
    status,
    id: id.value,
    projectId: projectId.value,
    title: title.value,
    description: description.value,
    lane: lane.value,
    createdAtEpochMs: dateField(row, 'created_at').getTime(),
  };
}

/** A ticket ID column of a stored row, which always parses. */
export function ticketIdField(row: unknown, column: string): TicketId {
  const parsed = TicketId.parse(stringField(row, column));
  if (!parsed.ok) {
    throw new Error(`A stored ${column} is not a ticket ID.`);
  }
  return parsed.value;
}

/** What each of `ticketIds` waits for, in id order, read with `runner`. */
async function blockersOf(
  runner: QueryRunner,
  orgId: OrgId,
  ticketIds: readonly TicketId[],
): Promise<BlockerLists> {
  const found = await runner.query(blockersSql, [orgId, ticketIds]);
  const lists = new Map<TicketId, TicketId[]>();
  for (const row of found.rows) {
    const ticketId = ticketIdField(row, 'ticket_id');
    lists.set(ticketId, [...(lists.get(ticketId) ?? []), ticketIdField(row, 'blocker_id')]);
  }
  return lists;
}

/**
 * The Postgres `TicketReader`. Each call is one read-only REPEATABLE READ transaction, so the
 * tickets, their project and the event log position come from the same snapshot (ADR 0024).
 */
export function createTicketReader(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): TicketReader {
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
    list: (orgId, projectId, { afterId, limit }, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        // The snapshot starts here, so the seq, the project and the page agree exactly.
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        const project = await runner.query(projectSql, [orgId, projectId]);
        if (project.rows.length === 0) {
          return err(projectNotFound);
        }
        const found =
          afterId === undefined
            ? await runner.query(firstPageSql, [orgId, projectId, limit])
            : await runner.query(nextPageSql, [orgId, projectId, afterId, limit]);
        const tickets = found.rows.map(ticketFrom);
        const blockers = await blockersOf(
          runner,
          orgId,
          tickets.map((ticket) => ticket.id),
        );
        return ok({ tickets, blockers, eventSeq });
      }),
    get: (orgId, projectId, ticketId, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        const found = await runner.query(oneTicketSql, [orgId, projectId, ticketId]);
        const [row] = found.rows;
        if (row === undefined) {
          return err(projectNotFound);
        }
        if (nullableStringField(row, 'id') === null) {
          return err(ticketNotFound);
        }
        const blockers = await blockersOf(runner, orgId, [ticketId]);
        return ok({ ticket: ticketFrom(row), blockerIds: blockers.get(ticketId) ?? [], eventSeq });
      }),
  };
}
