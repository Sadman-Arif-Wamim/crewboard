import type { StageJobStore } from '@crewboard/app';
import type { LeaseClaim, StageJobEventPayload } from '@crewboard/domain';
import type { EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { stageJobResultJson } from './stage-job-results.ts';
import {
  stageAttemptPayloadJson,
  stageJobColumns,
  stageJobFrom,
  stageJobPayloadJson,
} from './stage-job-rows.ts';

/**
 * The one statement a claim looks for a job with: the organization's oldest job that is queued or
 * whose lease ran out by `$2`, the app's clock. `SKIP LOCKED` passes over a job another claim has
 * locked, so two runners claiming at once never get the same one and neither waits. The status
 * list is stage_jobs_open_idx's, so the planner can use it.
 */
export const nextDueSql = `SELECT ${stageJobColumns} FROM stage_jobs
WHERE org_id = $1 AND status IN ('queued', 'leased')
  AND (status = 'queued' OR lease_expires_at <= $2)
ORDER BY queued_at, id
LIMIT 1
FOR UPDATE SKIP LOCKED`;

/** The fencing check of every write after a claim (ADR 0008): `$3`–`$5` must hold the lease now. */
const heldBy =
  "org_id = $1 AND id = $2 AND status = 'leased' AND holder_runner_id = $3 AND fencing_token = $4 AND lease_expires_at > $5";

/**
 * The Postgres `StageJobStore`, inside `transaction`: the transaction of the runner's write
 * route, which also stores its idempotency record. Each statement names the organization as well
 * as leaving it to row-level security, and every time is a parameter from the app's clock.
 */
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
  ) => {
    const appended = await eventStore.append(transaction, {
      type,
      version: 1,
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
    lockNextDue: async (nowEpochMs) => {
      const found = await runner.query(nextDueSql, [orgId, new Date(nowEpochMs)]);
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

    saveClaim: async (job, previousToken, event, traceId) => {
      await update(
        `UPDATE stage_jobs SET status = 'leased', fencing_token = $4, lease_id = $5,
           holder_runner_id = $6, lease_expires_at = $7
         WHERE org_id = $1 AND id = $2 AND fencing_token = $3 AND status = 'queued'`,
        [
          orgId,
          job.id,
          previousToken,
          job.lease.fencingToken,
          job.lease.leaseId,
          job.lease.holder,
          new Date(job.lease.expiresAtEpochMs),
        ],
      );
      return append('stage_job.claimed', event.payload, {}, traceId);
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
        version: 1,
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
