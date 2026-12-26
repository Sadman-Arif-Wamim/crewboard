import type { StageJobStore } from '@crewboard/app';
import {
  runLimitsJson,
  type LeaseClaim,
  type QueuedStageJob,
  type StageJobEventPayload,
  type StageJobQueued,
} from '@crewboard/domain';
import type { StageJobId } from '@crewboard/kernel';
import { readAgentProfileRow } from '../agent-profiles/agent-profile-rows.ts';
import type { EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import { nullableStringField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { stageJobResultJson } from './stage-job-results.ts';
import {
  roleSql,
  stageAttemptPayloadJson,
  stageJobColumns,
  stageJobFrom,
  stageJobPayloadJson,
  subjectColumns,
} from './stage-job-rows.ts';

/** The version a job's events are written at: 2, when a job may be a brief's (ADR 0037). */
const jobEventVersion = 2;
/** A claim's says which engine runs the job too (ADR 0043). */
const claimEventVersion = 3;

/**
 * Inserts a queued job, a ticket's or a brief's, with what its workflow attaches, and records it.
 * Runs inside `transaction`, the transaction of the decision to queue it.
 */
export async function insertQueuedJob(
  transaction: OrgTransaction,
  eventStore: EventStore,
  queued: {
    readonly job: QueuedStageJob;
    readonly event: StageJobQueued;
    readonly attachments: { readonly notes: string | null; readonly taskToken: Uint8Array };
    readonly traceId: string;
  },
): Promise<void> {
  const { job, event, attachments, traceId } = queued;
  await queryRunnerOf(transaction).query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, brief_id, run_id, stage, attempt, base_commit,
       base_run_id, queued_at, status, fencing_token, notes, task_token, trace_id, traceparent,
       role
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued', $12, $13, $14, $15, $16, $17)`,
    [
      ...[job.id, transaction.orgId, job.projectId, ...subjectColumns(job.subject)],
      ...[job.runId, job.stage, job.attempt, job.baseCommit, job.baseRunId],
      ...[new Date(job.queuedAtEpochMs), job.lease.fencingToken],
      ...[attachments.notes, Buffer.from(attachments.taskToken), traceId],
      eventStore.traceparentFor(traceId),
      job.role,
    ],
  );
  const appended = await eventStore.append(transaction, {
    type: 'stage_job.queued',
    version: jobEventVersion,
    actor: { kind: 'system', component: 'pipeline' },
    traceId,
    payload: stageAttemptPayloadJson(event.payload),
  });
  if (!appended.ok) {
    throw new Error(appended.error.message);
  }
}

/**
 * The one statement a claim looks for a job with: the organization's oldest job that is queued for
 * a role in `$3`, those the runner has an engine for (ADR 0043), or whose lease ran out by `$2`, the
 * app's clock. An overdue job is anyone's to abandon, or one whose only suitable runner died would
 * stay leased. `SKIP LOCKED` passes over a job another claim has locked, so two runners claiming at
 * once never get the same one and neither waits. The status list is stage_jobs_open_idx's, so the
 * planner can use it.
 */
export const nextDueSql = `SELECT ${stageJobColumns} FROM stage_jobs
WHERE org_id = $1 AND status IN ('queued', 'leased')
  AND ((status = 'queued' AND ${roleSql} = ANY($3::text[]))
    OR (status = 'leased' AND lease_expires_at <= $2))
ORDER BY queued_at, id
LIMIT 1
FOR UPDATE SKIP LOCKED`;

/** A job of the run in $2 whose tests passed on its own commit, $3: a range of the unique index. */
export const testsPassedOnBaseSql = `SELECT 1 FROM stage_jobs
WHERE org_id = $1 AND run_id = $2 AND status = 'completed'
  AND result -> 'change' ->> 'commit' = $3 AND result -> 'test' ->> 'status' = 'passed'
LIMIT 1`;

/** The fencing check of every write after a claim (ADR 0008): `$3`–`$5` must hold the lease now. */
const heldBy =
  "org_id = $1 AND id = $2 AND status = 'leased' AND holder_runner_id = $3 AND fencing_token = $4 AND lease_expires_at > $5";

/**
 * The Postgres `StageJobStore`, inside `transaction`: the transaction of the runner's write
 * route, which also stores its idempotency record. Each statement names the organization as well
 * as leaving it to row-level security, and every time is a parameter from the app's clock.
 */
/** The trace the job was queued in, for its runner to continue; null if none was stored. */
export async function readJobTraceparent(
  transaction: OrgTransaction,
  jobId: StageJobId,
): Promise<string | null> {
  const found = await queryRunnerOf(transaction).query(
    'SELECT traceparent FROM stage_jobs WHERE org_id = $1 AND id = $2',
    [transaction.orgId, jobId],
  );
  return nullableStringField(found.rows[0], 'traceparent');
}

export function stageJobStoreIn(
  transaction: OrgTransaction,
  eventStore: EventStore,
): StageJobStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;

  const update = async (sql: string, values: readonly unknown[]) => {
    const updated = await runner.query(`${sql} RETURNING id`, values);
    if (updated.rows.length !== 1) {
      throw new Error('No stage job matched the conditional update of a job locked for it.');
    }
  };
  const held = (jobId: string, claim: LeaseClaim, nowEpochMs: number) => [
    orgId,
    jobId,
    claim.holder,
    claim.fencingToken,
    new Date(nowEpochMs),
  ];
  const append = async (
    type: string,
    payload: StageJobEventPayload,
    extra: { [key: string]: JsonValue },
    traceId: string,
    version = jobEventVersion,
  ) => {
    const appended = await eventStore.append(transaction, {
      type,
      version,
      actor: { kind: 'runner', runnerId: payload.runnerId },
      traceId,
      payload: { ...stageJobPayloadJson(payload), ...extra },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
    return { eventSeq: appended.value.seq };
  };

  return {
    recordReport: async (runnerId, { engines, downloadsDependencies, problem }) => {
      await runner.query(
        `UPDATE runners SET engines = $3, downloads_dependencies = $4, problem = $5
         WHERE org_id = $1 AND id = $2
           AND (engines, downloads_dependencies, problem)
             IS DISTINCT FROM ($3::text[], $4::boolean, $5::text)`,
        [orgId, runnerId, engines, downloadsDependencies, problem],
      );
    },

    agentProfile: () => readAgentProfileRow(runner, orgId),

    lockNextDue: async (nowEpochMs, roles) => {
      const found = await runner.query(nextDueSql, [orgId, new Date(nowEpochMs), roles]);
      const [row] = found.rows;
      return row === undefined ? undefined : stageJobFrom(row);
    },

    lock: async (id) => {
      const found = await runner.query(
        `SELECT ${stageJobColumns} FROM stage_jobs WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [orgId, id],
      );
      const [row] = found.rows;
      return row === undefined ? undefined : stageJobFrom(row);
    },

    testsPassedOnBase: async ({ baseRunId, baseCommit }) => {
      if (baseRunId === null) {
        return false;
      }
      const found = await runner.query(testsPassedOnBaseSql, [orgId, baseRunId, baseCommit]);
      return found.rows.length > 0;
    },

    hasProposal: async (id) => {
      const found = await runner.query(
        'SELECT 1 FROM plan_proposals WHERE org_id = $1 AND job_id = $2 LIMIT 1',
        [orgId, id],
      );
      return found.rows.length > 0;
    },

    saveClaim: async (job, previousToken, event, traceId) => {
      await update(
        `UPDATE stage_jobs SET status = 'leased', fencing_token = $4, lease_id = $5,
           holder_runner_id = $6, lease_expires_at = $7, leased_at = $8, engine = $9,
           contract_version = $10, limits = $11, take_back_at = $12
         WHERE org_id = $1 AND id = $2 AND fencing_token = $3 AND status = 'queued'`,
        [
          orgId,
          job.id,
          previousToken,
          job.lease.fencingToken,
          job.lease.leaseId,
          job.lease.holder,
          new Date(job.lease.expiresAtEpochMs),
          new Date(event.occurredAtEpochMs),
          event.payload.engine,
          job.contractVersion,
          job.limits === null ? null : JSON.stringify(runLimitsJson(job.limits)),
          job.takeBackAtEpochMs === null ? null : new Date(job.takeBackAtEpochMs),
        ],
      );
      return append(
        'stage_job.claimed',
        event.payload,
        { engine: event.payload.engine },
        traceId,
        claimEventVersion,
      );
    },

    saveAbandoned: async (job, event, traceId) => {
      await update(
        `UPDATE stage_jobs SET status = 'abandoned', lease_id = NULL, holder_runner_id = NULL,
           lease_expires_at = NULL, abandoned_at = $4, abandon_reason = $5
         WHERE org_id = $1 AND id = $2 AND fencing_token = $3 AND status IN ('queued', 'leased')`,
        [orgId, job.id, job.lease.fencingToken, new Date(job.abandonedAtEpochMs), job.reason],
      );
      const appended = await eventStore.append(transaction, {
        type: 'stage_job.abandoned',
        version: jobEventVersion,
        actor: { kind: 'system', component: 'pipeline' },
        traceId,
        payload: {
          ...stageAttemptPayloadJson(event.payload),
          fencing_token: event.payload.fencingToken,
          reason: event.payload.reason,
        },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
    },

    saveRenewal: async (job, claim, nowEpochMs) => {
      await update(`UPDATE stage_jobs SET lease_expires_at = $6 WHERE ${heldBy}`, [
        ...held(job.id, claim, nowEpochMs),
        new Date(job.lease.expiresAtEpochMs),
      ]);
    },

    saveRelease: async (job, claim, nowEpochMs, event, traceId) => {
      await update(
        `UPDATE stage_jobs SET status = 'queued', lease_id = NULL, holder_runner_id = NULL,
           lease_expires_at = NULL
         WHERE ${heldBy}`,
        held(job.id, claim, nowEpochMs),
      );
      return append('stage_job.released', event.payload, { reason: event.payload.reason }, traceId);
    },

    saveCompletion: async (job, claim, nowEpochMs, event, traceId) => {
      await update(
        `UPDATE stage_jobs SET status = 'completed', lease_id = NULL, holder_runner_id = NULL,
           lease_expires_at = NULL, outcome = $6, completed_by = $7, completed_at = $8,
           result = $9
         WHERE ${heldBy}`,
        [
          ...held(job.id, claim, nowEpochMs),
          job.outcome,
          job.completedBy,
          new Date(job.completedAtEpochMs),
          job.result === null ? null : JSON.stringify(stageJobResultJson(job.result)),
        ],
      );
      return append(
        'stage_job.completed',
        event.payload,
        { outcome: event.payload.outcome },
        traceId,
      );
    },
  };
}
