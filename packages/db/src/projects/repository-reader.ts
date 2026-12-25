import type { RepositoryReader } from '@crewboard/app';
import { parseProjectKey } from '@crewboard/domain';
import { withAbortSignal } from '../abort-signal.ts';
import { booleanField, stringField } from '../rows.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';

/** Two primary-key lookups. The organization is named as well as left to row-level security. */
const stateSql = `SELECT p.key, r.project_id IS NOT NULL AS ready
FROM projects AS p
LEFT JOIN project_repositories AS r ON r.org_id = p.org_id AND r.project_id = p.id
WHERE p.org_id = $1 AND p.id = $2`;

/** The Postgres `RepositoryReader`. */
export function createRepositoryReader(deps: {
  readonly pool: TransactionPool;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): RepositoryReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  return {
    stateOf: (orgId, projectId, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          async (transaction) => {
            const found = await queryRunnerOf(transaction).query(stateSql, [orgId, projectId]);
            const [row] = found.rows;
            if (row === undefined) {
              return undefined;
            }
            const key = parseProjectKey(stringField(row, 'key'));
            if (!key.ok) {
              throw new Error('A stored project does not parse.');
            }
            return { projectKey: key.value, isReady: booleanField(row, 'ready') };
          },
          {
            signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
            access: 'snapshot',
          },
        ),
      ),
  };
}
