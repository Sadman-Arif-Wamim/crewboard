import type { RunnerStore } from '@crewboard/app';
import { maxPairingCodeAttempts } from '@crewboard/domain';
import type { EventStore } from '../events/event-store.ts';
import { bytesField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { pairingColumns, pairingFrom, runnerColumns, runnerFrom } from './runner-rows.ts';

/**
 * The Postgres `RunnerStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record. Every statement names the organization as well as
 * leaving it to row-level security, so tenancy holds twice.
 */
export function runnerStoreIn(transaction: OrgTransaction, eventStore: EventStore): RunnerStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    lockPairing: async (id) => {
      const found = await runner.query(
        `SELECT ${pairingColumns}, code_hash FROM runner_pairings
         WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [orgId, id],
      );
      const [row] = found.rows;
      return row === undefined
        ? undefined
        : { pairing: pairingFrom(row), codeHash: bytesField(row, 'code_hash') };
    },

    recordWrongCode: async (id) => {
      await runner.query(
        `UPDATE runner_pairings SET failed_code_attempts = failed_code_attempts + 1
         WHERE org_id = $1 AND id = $2 AND approved_at IS NULL AND failed_code_attempts < $3`,
        [orgId, id, maxPairingCodeAttempts],
      );
    },

    saveApproval: async (pairing) => {
      await runner.query(
        `UPDATE runner_pairings SET approved_by = $3, approved_at = $4
         WHERE org_id = $1 AND id = $2 AND approved_at IS NULL`,
        [orgId, pairing.id, pairing.approvedBy, new Date(pairing.approvedAtEpochMs)],
      );
    },

    lockRunner: async (id) => {
      const found = await runner.query(
        `SELECT ${runnerColumns} FROM runners
         WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL FOR UPDATE`,
        [orgId, id],
      );
      const [row] = found.rows;
      return row === undefined ? undefined : runnerFrom(row);
    },

    revoke: async (event, traceId) => {
      await runner.query(
        `UPDATE runners SET revoked_at = $3, revoked_by = $4
         WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL`,
        [orgId, event.payload.runnerId, new Date(event.occurredAtEpochMs), event.payload.revokedBy],
      );
      const appended = await eventStore.append(transaction, {
        type: 'runner.revoked',
        version: event.version,
        actor: { kind: 'user', userId: event.payload.revokedBy },
        traceId,
        payload: {
          org_id: event.payload.orgId,
          runner_id: event.payload.runnerId,
          revoked_by: event.payload.revokedBy,
        },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
      return { eventSeq: appended.value.seq };
    },
  };
}
