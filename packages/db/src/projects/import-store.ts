import { projectNotFound, type ImportStore } from '@crewboard/app';
import { repositoryUrlText, type ImportFailure } from '@crewboard/domain';
import { err, ok, type OrgId } from '@crewboard/kernel';
import type { EventActor, EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import { booleanField, stringField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { importColumns, importFrom } from './import-rows.ts';
import { originColumns, startingPointFrom } from './starting-point-column.ts';

// Every statement names the organization as well as leaving it to row-level security.

// NO KEY: a brief can still be added while an import holds the lock. A new ticket waits for it,
// because numbering one updates the project's row (ADR 0057). The wait is short: only files are
// renamed or removed under the lock. The upload and all of git's work are over by then.
const lockProjectSql = `SELECT ${originColumns} FROM projects
WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`;

/** Read after the lock, in a statement of its own, so it sees what the last holder committed. */
const isReadySql = `SELECT EXISTS (
  SELECT FROM project_repositories WHERE org_id = $1 AND project_id = $2
) AS ready`;

const runningSql = `SELECT ${importColumns} FROM project_imports
WHERE org_id = $1 AND project_id = $2 AND status = 'running'`;

const insertSql = `INSERT INTO project_imports
  (org_id, id, project_id, source, url, bytes, requested_by, requested_at, expires_at, status, phase)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', $10)`;

const findRunningSql = `SELECT ${importColumns} FROM project_imports
WHERE org_id = $1 AND id = $2 AND status = 'running'`;

const savePhaseSql = `UPDATE project_imports SET phase = $3, bytes = COALESCE($4, bytes)
WHERE org_id = $1 AND id = $2 AND status = 'running' RETURNING id`;

const endSql = `UPDATE project_imports SET status = $3, reason = $4, ended_at = $5
WHERE org_id = $1 AND id = $2 AND status = 'running' RETURNING id`;

const allRunningSql = `SELECT id FROM project_imports WHERE org_id = $1 AND status = 'running'`;

/** The organization's attempts that have not ended, whose files must stay. */
export function runningImportIds(
  pool: TransactionPool,
  orgId: OrgId,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  return withOrgTransaction(
    pool,
    orgId,
    async (transaction) => {
      const running = await queryRunnerOf(transaction).query(allRunningSql, [orgId]);
      return new Set(running.rows.map((row) => stringField(row, 'id')));
    },
    { signal, access: 'snapshot' },
  );
}

const systemActor: EventActor = { kind: 'system', component: 'import' };

/** The Postgres `ImportStore`, inside `transaction`. */
export function importStoreIn(transaction: OrgTransaction, eventStore: EventStore): ImportStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;

  const append = async (
    type: string,
    payload: { readonly [key: string]: JsonValue },
    actor: EventActor,
    traceId: string,
  ): Promise<number> => {
    const appended = await eventStore.append(transaction, {
      ...{ type, version: 1, actor, traceId },
      payload: { org_id: orgId, ...payload },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
    return appended.value.seq;
  };
  const end = async (id: string, status: string, reason: string | null, endedAtEpochMs: number) => {
    const ended = await runner.query(endSql, [orgId, id, status, reason, new Date(endedAtEpochMs)]);
    if (ended.rows.length !== 1) {
      throw new Error('No running import matched an attempt whose project is locked.');
    }
  };
  const saveFailure = async ({ attempt, event }: ImportFailure, traceId: string) => {
    await end(attempt.id, attempt.status, attempt.reason, attempt.endedAtEpochMs);
    const { projectId, importId, reason } = event.payload;
    await append(
      'repository.import_failed',
      { project_id: projectId, import_id: importId, reason },
      systemActor,
      traceId,
    );
  };

  return {
    lockProject: async (projectId) => {
      const [project] = (await runner.query(lockProjectSql, [orgId, projectId])).rows;
      if (project === undefined) {
        return err(projectNotFound);
      }
      const ready = await runner.query(isReadySql, [orgId, projectId]);
      const [row] = (await runner.query(runningSql, [orgId, projectId])).rows;
      const running = row === undefined ? undefined : importFrom(row);
      return ok({
        origin: startingPointFrom(project),
        isRepositoryReady: booleanField(ready.rows[0], 'ready'),
        running: running?.status === 'running' ? running : undefined,
      });
    },
    create: async ({ attempt, event, replaced }, traceId) => {
      if (replaced !== undefined) {
        await saveFailure(replaced, traceId);
      }
      await runner.query(insertSql, [
        ...[orgId, attempt.id, attempt.projectId, attempt.source],
        attempt.source === 'url' ? repositoryUrlText(attempt.url) : null,
        ...[attempt.bytes, attempt.requestedBy],
        new Date(attempt.requestedAtEpochMs),
        new Date(attempt.expiresAtEpochMs),
        attempt.phase,
      ]);
      const { projectId, importId, source, requestedBy } = event.payload;
      const eventSeq = await append(
        'repository.import_requested',
        { project_id: projectId, import_id: importId, source, requested_by: requestedBy },
        { kind: 'user', userId: requestedBy },
        traceId,
      );
      return { eventSeq };
    },
    findRunning: async (importId) => {
      const [row] = (await runner.query(findRunningSql, [orgId, importId])).rows;
      const attempt = row === undefined ? undefined : importFrom(row);
      return attempt?.status === 'running' ? attempt : undefined;
    },
    savePhase: async (importId, phase, receivedBytes) => {
      const values = [orgId, importId, phase, receivedBytes ?? null];
      const saved = await runner.query(savePhaseSql, values);
      return saved.rows.length === 1;
    },
    saveFailure,
    saveSuccess: ({ id, status, endedAtEpochMs }) => end(id, status, null, endedAtEpochMs),
  };
}
