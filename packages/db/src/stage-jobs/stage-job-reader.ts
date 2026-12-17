import type { StageJobReader } from '@crewboard/app';
import { withAbortSignal } from '../abort-signal.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';
import { stageJobColumns, stageJobFrom } from './stage-job-rows.ts';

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
  return {
    findJob: (orgId, id, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          async (transaction) => {
            const found = await queryRunnerOf(transaction).query(
              `SELECT ${stageJobColumns} FROM stage_jobs WHERE org_id = $1 AND id = $2`,
              [orgId, id],
            );
            const [row] = found.rows;
            return row === undefined ? undefined : stageJobFrom(row);
          },
          { signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]), access: 'snapshot' },
        ),
      ),
  };
}
