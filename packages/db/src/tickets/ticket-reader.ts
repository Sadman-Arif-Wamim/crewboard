import {
  projectNotFound,
  ticketNotFound,
  type BlockerLists,
  type TicketReader,
  type WaitingTickets,
} from '@crewboard/app';
import {
  parseAcceptanceCriteria,
  parseLane,
  parseTicketDescription,
  parseTicketTitle,
  TicketStatus,
  type Ticket,
} from '@crewboard/domain';
import {
  err,
  ok,
  ProjectId,
  RunId,
  TicketId,
  UserId,
  assertNever,
  type CancellationSignal,
  type OrgId,
  type Result,
} from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import {
  dateField,
  integerField,
  nullableDateField,
  nullableStringField,
  stringArrayField,
  stringField,
} from '../rows.ts';
import { agentRoleField, missingEnginesIn } from '../runs/waiting.ts';
import { roleSql } from '../stage-jobs/stage-job-rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type QueryRunner,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { labelsOf } from './label-rows.ts';
import { ticketKeyFrom } from './ticket-refs.ts';

const storedColumns = [
  ...['id', 'project_id', 'number', 'title', 'description', 'lane', 'status', 'created_at'],
  ...['run_id', 'status_since', 'approved_by', 'block_reason', 'acceptance_criteria', 'revision'],
];

/**
 * The columns `ticketFrom` reads, of the tickets a statement calls `tickets`. The project's key is
 * looked up in the select list, by primary key, so a statement that locks the ticket locks no
 * project.
 */
export function ticketColumnsOf(tickets: string): string {
  return [
    ...storedColumns.map((column) => `${tickets}.${column}`),
    `(SELECT own.key FROM projects AS own
      WHERE own.org_id = ${tickets}.org_id AND own.id = ${tickets}.project_id) AS project_key`,
  ].join(', ');
}
const ticketColumns = ticketColumnsOf('tickets');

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

/** The newest job of each run in $2, if no runner has it: one range of the unique index per run. */
export const waitingRunsSql = `SELECT run_id, role FROM (
  SELECT DISTINCT ON (run_id) run_id, status, ${roleSql} AS role FROM stage_jobs
  WHERE org_id = $1 AND run_id = ANY($2::uuid[])
  ORDER BY run_id, queued_at DESC, id DESC
) AS newest
WHERE status = 'queued'`;

/**
 * One ticket, and whether its project exists, in one statement: no row means no such project,
 * and a row whose ticket columns are null means the project lacks the ticket.
 */
export const oneTicketSql = `SELECT
  ${ticketColumnsOf('t')}
FROM projects AS p
LEFT JOIN tickets AS t ON t.org_id = p.org_id AND t.project_id = p.id AND t.id = $3
WHERE p.org_id = $1 AND p.id = $2`;

function isStatus(value: string): value is TicketStatus {
  return Object.values(TicketStatus).some((status) => status === value);
}

/** A column the ticket's status needs; the table's checks keep it there. */
function present<T>(value: T | null): T {
  if (value === null) {
    throw new Error('A stored ticket lacks a column its status needs.');
  }
  return value;
}

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('A stored ticket does not parse.');
  }
  return result.value;
}

/** A stored ticket in its state, with only the data that state carries. */
export function ticketFrom(row: unknown): Ticket {
  const status = stringField(row, 'status');
  if (!isStatus(status)) {
    throw new Error('A stored ticket has an unknown status.');
  }
  const base = {
    id: parsed(TicketId.parse(stringField(row, 'id'))),
    key: ticketKeyFrom(row),
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id'))),
    title: parsed(parseTicketTitle(stringField(row, 'title'))),
    description: parsed(parseTicketDescription(stringField(row, 'description'))),
    lane: parsed(parseLane(stringField(row, 'lane'))),
    acceptanceCriteria: parsed(
      parseAcceptanceCriteria(stringArrayField(row, 'acceptance_criteria')),
    ),
    revision: integerField(row, 'revision'),
    createdAtEpochMs: dateField(row, 'created_at').getTime(),
  };
  const since = () => present(nullableDateField(row, 'status_since')).getTime();
  const runId = () => parsed(RunId.parse(present(nullableStringField(row, 'run_id'))));
  switch (status) {
    case TicketStatus.Draft:
      return { ...base, status };
    case TicketStatus.Ready:
      return { ...base, status, readyAtEpochMs: since() };
    case TicketStatus.InProgress:
      return { ...base, status, runId: runId(), startedAtEpochMs: since() };
    case TicketStatus.InQa:
      return { ...base, status, runId: runId(), qaStartedAtEpochMs: since() };
    case TicketStatus.InReview:
      return { ...base, status, reviewRequestedAtEpochMs: since() };
    case TicketStatus.Done: {
      const approvedBy = parsed(UserId.parse(present(nullableStringField(row, 'approved_by'))));
      return { ...base, status, approvedBy, doneAtEpochMs: since() };
    }
    case TicketStatus.Blocked: {
      const reason = present(nullableStringField(row, 'block_reason'));
      return { ...base, status, reason, blockedAtEpochMs: since() };
    }
    default:
      return assertNever(status);
  }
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
export async function blockersOf(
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

/** Those of `tickets` whose run waits for a runner, and what each waits for. */
async function waitingOf(
  runner: QueryRunner,
  orgId: OrgId,
  tickets: readonly Ticket[],
): Promise<WaitingTickets> {
  const ticketOfRun = new Map<string, TicketId>(
    tickets.flatMap((ticket) =>
      ticket.status === TicketStatus.InProgress || ticket.status === TicketStatus.InQa
        ? [[ticket.runId, ticket.id] as const]
        : [],
    ),
  );
  const rows =
    ticketOfRun.size === 0
      ? []
      : (await runner.query(waitingRunsSql, [orgId, [...ticketOfRun.keys()]])).rows;
  if (rows.length === 0) {
    return new Map();
  }
  const missing = await missingEnginesIn(runner, orgId);
  return new Map(
    rows.flatMap((row) => {
      const ticketId = ticketOfRun.get(stringField(row, 'run_id'));
      return ticketId === undefined ? [] : [[ticketId, missing(agentRoleField(row))] as const];
    }),
  );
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
        const ticketIds = tickets.map((ticket) => ticket.id);
        const blockers = await blockersOf(runner, orgId, ticketIds);
        const labels = await labelsOf(runner, orgId, ticketIds);
        return ok({
          tickets,
          blockers,
          labels,
          waiting: await waitingOf(runner, orgId, tickets),
          eventSeq,
        });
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
        const labels = await labelsOf(runner, orgId, [ticketId]);
        const ticket = ticketFrom(row);
        const waiting = await waitingOf(runner, orgId, [ticket]);
        return ok({
          ...{ ticket, blockerIds: blockers.get(ticketId) ?? [], waiting, eventSeq },
          labels: labels.get(ticketId) ?? [],
        });
      }),
  };
}
