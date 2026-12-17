import type { MergeOutcome, MergeStore, RecordedMerge } from '@crewboard/app';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { ProjectId, RunId, type Result } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { booleanField, dateField, stringField } from '../rows.ts';
import { ticketIdField } from '../tickets/ticket-reader.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';

// Every statement names the organization as well as leaving it to row-level security.

/**
 * Separates this lock from the outbox's, class 21 (ADR 0021). Two projects whose IDs hash alike only
 * wait for each other.
 */
const mergeLockClass = 22;

const lockSql = 'SELECT pg_try_advisory_xact_lock($1, hashtext($2::text)) AS locked';

/** The last change a successful run made. A failed attempt's change is nobody's work to merge. */
const latestChangeSql = `
SELECT run_id, result -> 'change' ->> 'commit' AS commit FROM stage_jobs
WHERE org_id = $1 AND ticket_id = $2 AND status = 'completed' AND outcome = 'succeeded'
  AND result -> 'change' ->> 'commit' IS NOT NULL
ORDER BY queued_at DESC, id DESC LIMIT 1`;

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('A stored merge does not parse.');
  }
  return result.value;
}

function commitField(row: unknown, column: string): CommitId {
  return parsed(parseCommitId(stringField(row, column)));
}

/** The table's checks keep the columns each outcome needs. */
function outcomeFrom(row: unknown): MergeOutcome {
  const outcome = stringField(row, 'outcome');
  switch (outcome) {
    case 'merged':
      return { kind: outcome, mergeCommit: commitField(row, 'merge_commit') };
    case 'conflicted':
      return {
        kind: outcome,
        mainCommit: commitField(row, 'main_commit'),
        summary: stringField(row, 'conflict_summary'),
      };
    default:
      throw new Error('A stored merge has an unknown outcome.');
  }
}

function mergeFrom(row: unknown): RecordedMerge {
  return {
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id'))),
    ticketId: ticketIdField(row, 'ticket_id'),
    runId: parsed(RunId.parse(stringField(row, 'run_id'))),
    commit: commitField(row, 'approved_commit'),
    outcome: outcomeFrom(row),
    decidedAtEpochMs: dateField(row, 'decided_at').getTime(),
  };
}

/** The Postgres `MergeStore`, inside `transaction`. */
export function mergeStoreIn(transaction: OrgTransaction, eventStore: EventStore): MergeStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    tryLockRepository: async (projectId) => {
      const locked = await runner.query(lockSql, [mergeLockClass, projectId]);
      return booleanField(locked.rows[0], 'locked');
    },

    findMerge: async (runId) => {
      const found = await runner.query(
        `SELECT project_id, ticket_id, run_id, approved_commit, outcome, merge_commit, main_commit,
           conflict_summary, decided_at
         FROM ticket_merges WHERE org_id = $1 AND run_id = $2`,
        [orgId, runId],
      );
      const [row] = found.rows;
      return row === undefined ? undefined : mergeFrom(row);
    },

    latestChange: async (ticketId) => {
      const found = await runner.query(latestChangeSql, [orgId, ticketId]);
      const [row] = found.rows;
      return row === undefined
        ? undefined
        : {
            runId: parsed(RunId.parse(stringField(row, 'run_id'))),
            commit: commitField(row, 'commit'),
          };
    },

    recordMerge: async (
      { projectId, ticketId, runId, commit, outcome, decidedAtEpochMs },
      traceId,
    ) => {
      const [mergeCommit, mainCommit, summary] =
        outcome.kind === 'merged'
          ? [outcome.mergeCommit, null, null]
          : [null, outcome.mainCommit, outcome.summary];
      await runner.query(
        `INSERT INTO ticket_merges (
           org_id, project_id, ticket_id, run_id, approved_commit, outcome, merge_commit,
           main_commit, conflict_summary, decided_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          ...[orgId, projectId, ticketId, runId, commit, outcome.kind, mergeCommit],
          ...[mainCommit, summary, new Date(decidedAtEpochMs)],
        ],
      );
      if (mergeCommit === null) {
        return;
      }
      const appended = await eventStore.append(transaction, {
        type: 'ticket.merged',
        version: 1,
        actor: { kind: 'system', component: 'pipeline' },
        traceId,
        payload: {
          ...{ org_id: orgId, project_id: projectId, ticket_id: ticketId, run_id: runId },
          ...{ approved_commit: commit, merge_commit: mergeCommit },
        },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
    },
  };
}
