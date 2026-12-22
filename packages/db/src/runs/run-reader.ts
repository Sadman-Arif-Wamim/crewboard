import { runJobNotFound, runNotFound, type RunJob, type RunReader } from '@crewboard/app';
import {
  missingEngines,
  parseProgressBatch,
  type EngineName,
  type ProgressEntry,
} from '@crewboard/domain';
import { err, ok, RunnerId, type CancellationSignal, type OrgId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import { enginesField, readAgentProfileRow } from '../agent-profiles/agent-profile-rows.ts';
import type { EventStore } from '../events/event-store.ts';
import {
  dateField,
  integerField,
  jsonField,
  nullableDateField,
  nullableStringField,
  stringField,
} from '../rows.ts';
import { stageJobColumns, stageJobFrom } from '../stage-jobs/stage-job-rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type QueryRunner,
  type TransactionPool,
} from '../transaction.ts';

/** A run's jobs, oldest first: a range of `UNIQUE (org_id, run_id, stage, attempt)`. */
export const runJobsSql = `SELECT ${stageJobColumns}, leased_at, progress_pruned_at, trace_id FROM stage_jobs
WHERE org_id = $1 AND run_id = $2
ORDER BY queued_at, id`;

const runnerNamesSql = 'SELECT id, name FROM runners WHERE org_id = $1 AND id = ANY($2::uuid[])';

/** What each paired runner said it can start, with its last claim. */
const pairedEnginesSql = 'SELECT engines FROM runners WHERE org_id = $1 AND revoked_at IS NULL';

const jobOfRunSql = 'SELECT status FROM stage_jobs WHERE org_id = $1 AND id = $2 AND run_id = $3';

const runExistsSql = 'SELECT 1 FROM stage_jobs WHERE org_id = $1 AND run_id = $2 LIMIT 1';

/** A page of a job's progress: a range of the table's primary key. */
export const progressPageSql = `SELECT seq, body, recorded_at FROM stage_job_progress
WHERE org_id = $1 AND job_id = $2 AND seq > $3
ORDER BY seq
LIMIT $4`;

/** A stored entry, parsed again as the domain parsed it when the runner reported it. */
function entryFrom(row: unknown): ProgressEntry {
  const parsed = parseProgressBatch([jsonField(row, 'body')]);
  const [entry] = parsed.ok ? parsed.value : [];
  if (entry === undefined) {
    throw new Error('A stored progress entry does not parse.');
  }
  return entry;
}

function runnerIdFrom(text: string): RunnerId {
  const id = RunnerId.parse(text);
  if (!id.ok) {
    throw new Error('A stored runner ID does not parse.');
  }
  return id.value;
}

function runJobFrom(row: unknown): Omit<RunJob, 'waitingFor'> {
  return {
    job: stageJobFrom(row),
    leasedAtEpochMs: nullableDateField(row, 'leased_at')?.getTime() ?? null,
    progressPrunedAtEpochMs: nullableDateField(row, 'progress_pruned_at')?.getTime() ?? null,
    traceId: nullableStringField(row, 'trace_id'),
  };
}

/** Adds what each queued job waits for, read only when the run has one. */
async function withWaitingFor(
  runner: QueryRunner,
  orgId: OrgId,
  jobs: readonly Omit<RunJob, 'waitingFor'>[],
): Promise<RunJob[]> {
  if (!jobs.some(({ job }) => job.status === 'queued')) {
    return jobs.map((job) => ({ ...job, waitingFor: null }));
  }
  const profile = await readAgentProfileRow(runner, orgId);
  const paired: readonly EngineName[] = (
    await runner.query(pairedEnginesSql, [orgId])
  ).rows.flatMap(enginesField);
  return jobs.map((entry) => ({
    ...entry,
    waitingFor:
      entry.job.status === 'queued' ? missingEngines(profile, entry.job.role, paired) : null,
  }));
}

/**
 * The Postgres `RunReader`: each read in a read-only snapshot transaction of the organization, so
 * row-level security applies as well as the `org_id` in each query, and a job's status agrees
 * exactly with the progress read beside it.
 */
export function createRunReader(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): RunReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const inSnapshot = <T>(
    orgId: OrgId,
    signal: CancellationSignal,
    work: (transaction: OrgTransaction) => Promise<T>,
  ): Promise<T> =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(deps.pool, orgId, work, {
        signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
        access: 'snapshot',
      }),
    );

  return {
    read: (orgId, runId, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        // The snapshot starts here, so the seq and everything read after it agree exactly.
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        const found = (await runner.query(runJobsSql, [orgId, runId])).rows.map(runJobFrom);
        const [first, ...rest] = await withWaitingFor(runner, orgId, found);
        if (first === undefined) {
          return err(runNotFound);
        }
        const jobs: readonly [RunJob, ...RunJob[]] = [first, ...rest];
        const holders = [
          ...new Set(
            jobs.flatMap(({ job }) => (job.status === 'leased' ? [job.lease.holder] : [])),
          ),
        ];
        const names =
          holders.length === 0 ? [] : (await runner.query(runnerNamesSql, [orgId, holders])).rows;
        const runnerNames = new Map(
          names.map((row) => [runnerIdFrom(stringField(row, 'id')), stringField(row, 'name')]),
        );
        return ok({
          runId,
          projectId: first.job.projectId,
          subject: first.job.subject,
          jobs,
          runnerNames,
          eventSeq,
        });
      }),

    readProgress: (orgId, runId, jobId, page, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const [job] = (await runner.query(jobOfRunSql, [orgId, jobId, runId])).rows;
        if (job === undefined) {
          const ofRun = await runner.query(runExistsSql, [orgId, runId]);
          return err(ofRun.rows.length === 0 ? runNotFound : runJobNotFound);
        }
        const status = stringField(job, 'status');
        const rows = await runner.query(progressPageSql, [orgId, jobId, page.afterSeq, page.limit]);
        return ok({
          entries: rows.rows.map((row) => ({
            seq: integerField(row, 'seq'),
            recordedAtEpochMs: dateField(row, 'recorded_at').getTime(),
            entry: entryFrom(row),
          })),
          jobEnded: status === 'completed' || status === 'abandoned',
        });
      }),
  };
}
