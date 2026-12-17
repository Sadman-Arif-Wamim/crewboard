import type { ProgressStore } from '@crewboard/app';
import { progressEntryBytes } from '@crewboard/domain';
import { integerField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';

/** The job's totals: one range of the primary key. */
const totalsSql = `SELECT count(*)::integer AS entries, coalesce(sum(bytes), 0)::integer AS bytes
FROM stage_job_progress WHERE org_id = $1 AND job_id = $2`;

/** Appends a batch in one statement, numbering it after the job's last entry. */
const appendSql = `INSERT INTO stage_job_progress (
  org_id, job_id, seq, fencing_token, kind, body, bytes, recorded_at
)
SELECT $1, $2, $3 + entry.ordinality, $4, entry.body ->> 'kind', entry.body, entry.bytes, $7
FROM unnest($5::jsonb[], $6::integer[]) WITH ORDINALITY AS entry (body, bytes, ordinality)`;

/**
 * The Postgres `ProgressStore`, inside the transaction of a runner's fenced write. The use case
 * holds the job's lock, so the count it read is still the job's last `seq` when it appends.
 */
export function progressStoreIn(transaction: OrgTransaction): ProgressStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  const totalsOf = async (jobId: string) => {
    const [row] = (await runner.query(totalsSql, [orgId, jobId])).rows;
    return { entries: integerField(row, 'entries'), bytes: integerField(row, 'bytes') };
  };
  return {
    totals: (job) => totalsOf(job.id),
    append: async (job, entries, nowEpochMs) => {
      const { entries: stored } = await totalsOf(job.id);
      await runner.query(appendSql, [
        orgId,
        job.id,
        stored,
        job.lease.fencingToken,
        entries.map((entry) => JSON.stringify(entry)),
        entries.map(progressEntryBytes),
        new Date(nowEpochMs),
      ]);
    },
  };
}
