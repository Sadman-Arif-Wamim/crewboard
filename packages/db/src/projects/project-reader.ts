import type { ProjectReader } from '@crewboard/app';
import { parseProjectKey, parseProjectName, type Project } from '@crewboard/domain';
import { OrgId, ProjectId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { dateField, stringField } from '../rows.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';
import { importColumns, importFrom } from './import-rows.ts';
import { originColumns, startingPointFrom } from './starting-point-column.ts';

const columns = `id, org_id, key, name, created_at, ${originColumns}`;

// Two statements rather than `$2 IS NULL OR id > $2`: each is one range of the (org_id, id)
// index. org_id is named as well as left to row-level security, so tenancy holds twice.
/** The first page. */
export const firstPageSql = `SELECT ${columns} FROM projects WHERE org_id = $1 ORDER BY id LIMIT $2`;
/** A page after the project in $2. */
export const nextPageSql = `SELECT ${columns} FROM projects WHERE org_id = $1 AND id > $2 ORDER BY id LIMIT $3`;

/** Which of the projects in $2 have a ready repository: one primary-key lookup each. */
export const readyRepositoriesSql = `SELECT project_id FROM project_repositories
WHERE org_id = $1 AND project_id = ANY($2::uuid[])`;

/**
 * The latest import of each project in $2 that has had one: one range of the
 * (org_id, project_id, id) index each, read backwards for a single row.
 */
export const latestImportsSql = `SELECT latest.*
FROM unnest($2::uuid[]) AS page (project_id)
CROSS JOIN LATERAL (
  SELECT ${importColumns} FROM project_imports AS i
  WHERE i.org_id = $1 AND i.project_id = page.project_id
  ORDER BY i.id DESC LIMIT 1
) AS latest`;

function projectFrom(row: unknown): Project {
  const id = ProjectId.parse(stringField(row, 'id'));
  const orgId = OrgId.parse(stringField(row, 'org_id'));
  const key = parseProjectKey(stringField(row, 'key'));
  const name = parseProjectName(stringField(row, 'name'));
  if (!id.ok || !orgId.ok || !key.ok || !name.ok) {
    throw new Error('A stored project does not parse.');
  }
  return {
    id: id.value,
    orgId: orgId.value,
    key: key.value,
    name: name.value,
    startingPoint: startingPointFrom(row),
    createdAtEpochMs: dateField(row, 'created_at').getTime(),
  };
}

/**
 * The Postgres `ProjectReader`. Each page is one read-only REPEATABLE READ transaction, so its
 * projects and its event log position come from the same snapshot (ADR 0024).
 */
export function createProjectReader(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one page may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): ProjectReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  return {
    list: (orgId, { afterId, limit }, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          async (transaction) => {
            const runner = queryRunnerOf(transaction);
            // The snapshot starts before this, so the seq and the page agree exactly.
            const eventSeq = await deps.eventStore.lastSeq(transaction);
            const found =
              afterId === undefined
                ? await runner.query(firstPageSql, [orgId, limit])
                : await runner.query(nextPageSql, [orgId, afterId, limit]);
            const projects = found.rows.map(projectFrom);
            const projectIds = projects.map((project) => project.id);
            const ready = await runner.query(readyRepositoriesSql, [orgId, projectIds]);
            const readyRepositories = new Set(
              ready.rows.map((row) => {
                const projectId = ProjectId.parse(stringField(row, 'project_id'));
                if (!projectId.ok) {
                  throw new Error('A stored repository names no project.');
                }
                return projectId.value;
              }),
            );
            const imported = projects.filter(
              ({ startingPoint }) => startingPoint.kind === 'import',
            );
            const attempts =
              imported.length === 0
                ? []
                : (await runner.query(latestImportsSql, [orgId, imported.map(({ id }) => id)]))
                    .rows;
            const latestImports = new Map(
              attempts.map(importFrom).map((attempt) => [attempt.projectId, attempt]),
            );
            return { projects, readyRepositories, latestImports, eventSeq };
          },
          {
            signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
            access: 'snapshot',
          },
        ),
      ),
  };
}
