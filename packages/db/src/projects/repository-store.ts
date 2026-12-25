import { projectNotFound, type RepositoryStore } from '@crewboard/app';
import { parseCommitId } from '@crewboard/domain';
import { err, ok, OrgId, ProjectId } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { dateField, stringField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { originColumns, startingPointFrom } from './starting-point-column.ts';

// INSERT ... SELECT from projects, so a project the organization does not have inserts nothing
// rather than failing the foreign key, which would abort the transaction. ON CONFLICT for a
// repository recorded before: a concurrent record of the same project waits here for the other
// to commit, then inserts nothing. org_id is named as well as left to row-level security.
const insertSql = `
INSERT INTO project_repositories (project_id, org_id, initial_commit, ready_at)
SELECT p.id, p.org_id, $3, $4 FROM projects AS p WHERE p.org_id = $1 AND p.id = $2
ON CONFLICT (project_id) DO NOTHING
RETURNING project_id`;

const recordedSql = `
SELECT project_id, org_id, initial_commit, ready_at FROM project_repositories
WHERE org_id = $1 AND project_id = $2`;

function repositoryFrom(row: unknown) {
  const projectId = ProjectId.parse(stringField(row, 'project_id'));
  const orgId = OrgId.parse(stringField(row, 'org_id'));
  const initialCommit = parseCommitId(stringField(row, 'initial_commit'));
  if (!projectId.ok || !orgId.ok || !initialCommit.ok) {
    throw new Error('A stored project repository does not parse.');
  }
  return {
    projectId: projectId.value,
    orgId: orgId.value,
    initialCommit: initialCommit.value,
    readyAtEpochMs: dateField(row, 'ready_at').getTime(),
  };
}

/** The Postgres `RepositoryStore`, inside `transaction`. */
export function repositoryStoreIn(
  transaction: OrgTransaction,
  eventStore: EventStore,
): RepositoryStore {
  const runner = queryRunnerOf(transaction);
  return {
    startingPointOf: async (projectId) => {
      const found = await runner.query(
        `SELECT ${originColumns} FROM projects WHERE org_id = $1 AND id = $2`,
        [transaction.orgId, projectId],
      );
      const [row] = found.rows;
      return row === undefined ? err(projectNotFound) : ok(startingPointFrom(row));
    },
    record: async ({ repository, event }, traceId) => {
      const inserted = await runner.query(insertSql, [
        transaction.orgId,
        repository.projectId,
        repository.initialCommit,
        new Date(repository.readyAtEpochMs),
      ]);
      if (inserted.rows.length === 0) {
        const recorded = await runner.query(recordedSql, [transaction.orgId, repository.projectId]);
        const [row] = recorded.rows;
        return row === undefined
          ? err(projectNotFound)
          : ok({ kind: 'already-recorded', repository: repositoryFrom(row) });
      }
      const appended = await eventStore.append(transaction, {
        type: 'repository.ready',
        version: event.version,
        actor: { kind: 'system', component: 'worker' },
        traceId,
        payload: {
          org_id: event.payload.orgId,
          project_id: event.payload.projectId,
          initial_commit: event.payload.initialCommit,
        },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
      return ok({ kind: 'recorded', eventSeq: appended.value.seq });
    },
  };
}
