import type { JobTicket, StageJobReader } from '@crewboard/app';
import {
  parseAcceptanceCriteria,
  parseLane,
  parseTicketDescription,
  parseTicketTitle,
} from '@crewboard/domain';
import type { CancellationSignal, OrgId, StageJobId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import { nullableStringField, stringArrayField, stringField } from '../rows.ts';
import { ticketKeyFrom } from '../tickets/ticket-refs.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';
import { stageJobColumns, stageJobFrom } from './stage-job-rows.ts';

const oneJobSql = `SELECT ${stageJobColumns} FROM stage_jobs WHERE org_id = $1 AND id = $2`;

/** The text of a ticket's job's ticket, and the notes the job was queued with. The ticket always exists: the job's foreign key needs it. */
const jobTicketSql = `SELECT t.number, p.key AS project_key, t.title, t.description,
  t.acceptance_criteria, t.lane, j.notes
FROM stage_jobs AS j
JOIN tickets AS t ON t.org_id = j.org_id AND t.project_id = j.project_id AND t.id = j.ticket_id
JOIN projects AS p ON p.org_id = t.org_id AND p.id = t.project_id
WHERE j.org_id = $1 AND j.id = $2`;

function jobTicketFrom(row: unknown): JobTicket {
  const title = parseTicketTitle(stringField(row, 'title'));
  const description = parseTicketDescription(stringField(row, 'description'));
  const criteria = parseAcceptanceCriteria(stringArrayField(row, 'acceptance_criteria'));
  const lane = parseLane(stringField(row, 'lane'));
  if (!title.ok || !description.ok || !criteria.ok || !lane.ok) {
    throw new Error('A stored ticket does not parse.');
  }
  return {
    key: ticketKeyFrom(row),
    title: title.value,
    description: description.value,
    acceptanceCriteria: criteria.value,
    lane: lane.value,
    notes: nullableStringField(row, 'notes'),
  };
}

/**
 * The Postgres `StageJobReader`: each read in a read-only snapshot transaction of the organization, so
 * row-level security applies as well as the `org_id` in the query.
 */
export function createStageJobReader(deps: {
  readonly pool: TransactionPool;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): StageJobReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const inSnapshot = <T>(
    orgId: OrgId,
    signal: CancellationSignal,
    read: (query: ReturnType<typeof queryRunnerOf>) => Promise<T>,
  ): Promise<T> =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(deps.pool, orgId, (transaction) => read(queryRunnerOf(transaction)), {
        signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
        access: 'snapshot',
      }),
    );
  const findIn = async (query: ReturnType<typeof queryRunnerOf>, orgId: OrgId, id: StageJobId) => {
    const [row] = (await query.query(oneJobSql, [orgId, id])).rows;
    return row === undefined ? undefined : stageJobFrom(row);
  };
  return {
    findJob: (orgId, id, signal) => inSnapshot(orgId, signal, (query) => findIn(query, orgId, id)),
    findJobWithTicket: (orgId, id, signal) =>
      inSnapshot(orgId, signal, async (query) => {
        const job = await findIn(query, orgId, id);
        if (job === undefined) {
          return undefined;
        }
        if (job.subject.kind === 'brief') {
          return { job, ticket: undefined };
        }
        const [row] = (await query.query(jobTicketSql, [orgId, id])).rows;
        if (row === undefined) {
          throw new Error('A stage job’s ticket is missing.');
        }
        return { job, ticket: jobTicketFrom(row) };
      }),
  };
}
