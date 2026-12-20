import { integerField } from '../rows.ts';
import { queryOnce, type Pingable } from '../pool.ts';

/** What one batch of the retention function did. */
export interface ProgressRetentionBatch {
  readonly rowsDeleted: number;
  /** Jobs whose progress is now all gone, and which are marked with `progress_pruned_at`. */
  readonly jobsCleared: number;
}

/**
 * Deletes up to `maxRows` progress entries of jobs that ended before `finishedBeforeMs`, and marks
 * the jobs that have none left. A batch that did nothing means nothing is left. Runs as
 * crewboard_worker, the only role allowed to call the function, which bypasses row-level security
 * for this one purpose (ADR 0042).
 */
export async function deleteOldRunProgress(
  pool: Pingable,
  options: {
    readonly finishedBeforeMs: number;
    readonly clearedAtMs: number;
    readonly maxRows: number;
    readonly signal: AbortSignal;
  },
): Promise<ProgressRetentionBatch> {
  const result = await queryOnce(
    pool,
    'SELECT rows_deleted, jobs_cleared FROM public.crewboard_delete_old_run_progress($1, $2, $3)',
    options.signal,
    [new Date(options.finishedBeforeMs), new Date(options.clearedAtMs), options.maxRows],
  );
  const rows =
    typeof result === 'object' && result !== null && 'rows' in result ? result.rows : undefined;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Expected the progress retention function to return exactly one row.');
  }
  return {
    rowsDeleted: integerField(rows[0], 'rows_deleted'),
    jobsCleared: integerField(rows[0], 'jobs_cleared'),
  };
}
