import {
  projectNotFound,
  type ProjectSummaryReader,
  type ProjectSummaryStore,
} from '@crewboard/app';
import { parseCommitId, parseProjectSummary, summaryFormat } from '@crewboard/domain';
import { err, ok, OrgId, ProjectId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import { queryOnce, type Pingable } from '../pool.ts';
import { integerField, stringField } from '../rows.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';

const versionSql = `SELECT commit, format FROM project_summaries
WHERE org_id = $1 AND project_id = $2`;

const insertSql = `
INSERT INTO project_summaries (org_id, project_id, commit, format, summary, made_at)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (project_id) DO NOTHING
RETURNING project_id`;

// Two that replace the same version: the second waits for the first, then finds another version.
const updateSql = `
UPDATE project_summaries SET commit = $3, format = $4, summary = $5, made_at = $6
WHERE org_id = $1 AND project_id = $2 AND commit = $7 AND format = $8
RETURNING project_id`;

/** Two primary-key lookups. A summary in another format counts as none. */
const summarySql = `SELECT p.id, s.commit, s.summary
FROM projects AS p
LEFT JOIN project_summaries AS s
  ON s.org_id = p.org_id AND s.project_id = p.id AND s.format = $3
WHERE p.org_id = $1 AND p.id = $2`;

function commitFrom(row: unknown) {
  const commit = parseCommitId(stringField(row, 'commit'));
  if (!commit.ok) {
    throw new Error('A stored summary’s commit does not parse.');
  }
  return commit.value;
}

const summaryField = (row: unknown): unknown =>
  typeof row === 'object' && row !== null && 'summary' in row ? row.summary : null;

/** The Postgres `ProjectSummaryStore` and `ProjectSummaryReader`. */
export function createProjectSummaryStore(deps: {
  readonly pool: TransactionPool;
  /** The longest one call may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): ProjectSummaryStore & ProjectSummaryReader {
  const query = (
    orgId: OrgId,
    signal: Parameters<ProjectSummaryStore['versionOf']>[2],
    sql: string,
    values: readonly unknown[],
    access?: 'snapshot',
  ) =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(
        deps.pool,
        orgId,
        async (transaction) =>
          (await queryRunnerOf(transaction).query(sql, [orgId, ...values])).rows,
        {
          signal: AbortSignal.any([caller, AbortSignal.timeout(deps.timeoutMs ?? 5_000)]),
          ...(access === undefined ? {} : { access }),
        },
      ),
    );
  return {
    versionOf: async (orgId, projectId, signal) => {
      const [row] = await query(orgId, signal, versionSql, [projectId], 'snapshot');
      return row === undefined
        ? undefined
        : { commit: commitFrom(row), format: integerField(row, 'format') };
    },
    save: async (made, replaced, signal) => {
      const { orgId, projectId, commit, format, summary, madeAtEpochMs } = made;
      const values = [projectId, commit, format, JSON.stringify(summary), new Date(madeAtEpochMs)];
      const saved =
        replaced === undefined
          ? await query(orgId, signal, insertSql, values)
          : await query(orgId, signal, updateSql, [...values, replaced.commit, replaced.format]);
      return saved.length === 1;
    },
    summaryOf: async (orgId, projectId, signal) => {
      const [row] = await query(orgId, signal, summarySql, [projectId, summaryFormat], 'snapshot');
      if (row === undefined) {
        return err(projectNotFound);
      }
      const stored = summaryField(row);
      if (stored === null) {
        return ok(undefined);
      }
      const summary = parseProjectSummary(stored);
      if (summary === undefined) {
        throw new Error('A stored summary does not parse.');
      }
      return ok({ commit: commitFrom(row), summary });
    },
  };
}

export interface StaleSummary {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
}

/**
 * One page of the projects, in any organization, whose summary is missing or out of date, in
 * project ID order after `afterId`. Runs as crewboard_worker, the only role allowed to call the
 * function, which bypasses row-level security for this one purpose (ADR 0055).
 */
export async function staleProjectSummaries(
  pool: Pingable,
  page: { readonly afterId: ProjectId | undefined; readonly limit: number },
  signal: AbortSignal,
): Promise<readonly StaleSummary[]> {
  const result = await queryOnce(
    pool,
    'SELECT org_id, project_id FROM public.crewboard_stale_project_summaries($1, $2, $3)',
    signal,
    [summaryFormat, page.afterId ?? null, page.limit],
  );
  const rows: unknown =
    typeof result === 'object' && result !== null && 'rows' in result ? result.rows : undefined;
  if (!Array.isArray(rows)) {
    throw new Error('Expected rows of projects with an old summary.');
  }
  return rows.map((row: unknown) => {
    const orgId = OrgId.parse(stringField(row, 'org_id'));
    const projectId = ProjectId.parse(stringField(row, 'project_id'));
    if (!orgId.ok || !projectId.ok) {
      throw new Error('A stored project’s IDs do not parse.');
    }
    return { orgId: orgId.value, projectId: projectId.value };
  });
}
