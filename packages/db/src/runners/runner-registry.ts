import type { RunnerRegistry } from '@crewboard/app';
import { maxPendingPairings } from '@crewboard/domain';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { integerField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type TransactionAccess,
  type TransactionPool,
} from '../transaction.ts';
import { pairingColumns, pairingFrom, runnerColumns, runnerFrom } from './runner-rows.ts';
import { pairingCodeHash, secretHash } from './secrets.ts';

/** Clears at most this many expired requests each time a runner asks to pair. */
const expiredPerRequest = 100;

/**
 * The one statement that claims a request: it succeeds only for an approved, unexpired,
 * unclaimed request whose poll secret matches, and a second claim finds it claimed. Under READ
 * COMMITTED, a concurrent claim waits for this row's lock, then re-checks `claimed_at IS NULL`
 * against the committed row and updates nothing.
 */
export const claimSql = `UPDATE runner_pairings SET claimed_at = $4, runner_id = $5
WHERE org_id = $1 AND id = $2 AND poll_secret_hash = $3
  AND approved_at IS NOT NULL AND claimed_at IS NULL AND expires_at > $4
RETURNING ${pairingColumns}`;

/** The Postgres `RunnerRegistry`: each call one transaction of the organization. */
export function createRunnerRegistry(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one call may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): RunnerRegistry {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const inOrg = <T>(
    orgId: Parameters<typeof withOrgTransaction>[1],
    signal: Parameters<RunnerRegistry['recordSeen']>[3],
    access: TransactionAccess,
    work: Parameters<typeof withOrgTransaction<T>>[2],
  ): Promise<T> =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(deps.pool, orgId, work, {
        signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
        access,
      }),
    );

  return {
    requestPairing: (orgId, nowEpochMs, decide, signal) =>
      inOrg(orgId, signal, 'read-write', async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const now = new Date(nowEpochMs);
        // Serializes the organization's requests, so the count below holds until commit.
        const organization = await runner.query(
          'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
          [orgId],
        );
        if (organization.rows.length === 0) {
          return decide({ kind: 'missing' });
        }
        await runner.query(
          `DELETE FROM runner_pairings WHERE id IN (
             SELECT id FROM runner_pairings
             WHERE org_id = $1 AND claimed_at IS NULL AND expires_at <= $2
             LIMIT ${String(expiredPerRequest)})`,
          [orgId, now],
        );
        const waiting = await runner.query(
          `SELECT count(*)::integer AS waiting FROM runner_pairings
           WHERE org_id = $1 AND claimed_at IS NULL AND expires_at > $2`,
          [orgId, now],
        );
        const decided = decide({
          kind: 'found',
          pendingCount: integerField(waiting.rows[0], 'waiting'),
        });
        if (!decided.ok) {
          return decided;
        }
        const { pairing, code, pollSecret } = decided.value;
        await runner.query(
          `INSERT INTO runner_pairings
             (id, org_id, name, code_hash, poll_secret_hash, requested_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            pairing.id,
            pairing.orgId,
            pairing.name,
            pairingCodeHash(code),
            secretHash(pollSecret),
            new Date(pairing.requestedAtEpochMs),
            new Date(pairing.expiresAtEpochMs),
          ],
        );
        return decided;
      }),

    claimPairing: (input, decide, signal) =>
      inOrg(input.orgId, signal, 'read-write', async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const pollSecretHash = secretHash(input.pollSecret);
        const now = new Date(input.nowEpochMs);
        const claimed = await runner.query(claimSql, [
          input.orgId,
          input.pairingId,
          pollSecretHash,
          now,
          input.runnerId,
        ]);
        const [row] = claimed.rows;
        if (row === undefined) {
          const found = await runner.query(
            `SELECT ${pairingColumns} FROM runner_pairings
             WHERE org_id = $1 AND id = $2 AND poll_secret_hash = $3`,
            [input.orgId, input.pairingId, pollSecretHash],
          );
          const [current] = found.rows;
          return {
            kind: 'unclaimed' as const,
            pairing: current === undefined ? undefined : pairingFrom(current),
          };
        }
        const pairing = pairingFrom(row);
        if (pairing.status !== 'claimed') {
          throw new Error('A claimed pairing request reads back unclaimed.');
        }
        const { runner: paired, event } = decide(pairing);
        await runner.query(
          `INSERT INTO runners
             (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, $6, $6)`,
          [
            paired.id,
            paired.orgId,
            paired.name,
            secretHash(input.credential),
            paired.approvedBy,
            new Date(paired.pairedAtEpochMs),
          ],
        );
        const appended = await deps.eventStore.append(transaction, {
          type: 'runner.paired',
          version: event.version,
          // The person who approved made the decision; the runner only collected it.
          actor: { kind: 'user', userId: event.payload.approvedBy },
          traceId: input.traceId,
          payload: {
            org_id: event.payload.orgId,
            runner_id: event.payload.runnerId,
            approved_by: event.payload.approvedBy,
          },
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
        return { kind: 'claimed' as const, runner: paired, eventSeq: appended.value.seq };
      }),

    listPendingPairings: (orgId, nowEpochMs, signal) =>
      inOrg(orgId, signal, 'snapshot', async (transaction) => {
        const found = await queryRunnerOf(transaction).query(
          `SELECT ${pairingColumns} FROM runner_pairings
           WHERE org_id = $1 AND approved_at IS NULL AND expires_at > $2
           ORDER BY requested_at, id
           LIMIT ${String(maxPendingPairings)}`,
          [orgId, new Date(nowEpochMs)],
        );
        return found.rows.map(pairingFrom);
      }),

    listRunners: (orgId, { afterId, limit }, signal) =>
      inOrg(orgId, signal, 'snapshot', async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const found =
          afterId === undefined
            ? await runner.query(
                `SELECT ${runnerColumns} FROM runners
                 WHERE org_id = $1 AND revoked_at IS NULL ORDER BY id LIMIT $2`,
                [orgId, limit],
              )
            : await runner.query(
                `SELECT ${runnerColumns} FROM runners
                 WHERE org_id = $1 AND revoked_at IS NULL AND id > $2 ORDER BY id LIMIT $3`,
                [orgId, afterId, limit],
              );
        return found.rows.map(runnerFrom);
      }),

    findByCredential: (orgId, credential, signal) =>
      inOrg(orgId, signal, 'snapshot', async (transaction) => {
        const found = await queryRunnerOf(transaction).query(
          `SELECT ${runnerColumns} FROM runners
           WHERE org_id = $1 AND credential_hash = $2 AND revoked_at IS NULL`,
          [orgId, secretHash(credential)],
        );
        const [row] = found.rows;
        return row === undefined ? undefined : runnerFrom(row);
      }),

    recordSeen: (orgId, runnerId, atEpochMs, signal) =>
      inOrg(orgId, signal, 'read-write', async (transaction) => {
        await queryRunnerOf(transaction).query(
          `UPDATE runners SET last_seen_at = $3
           WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL AND last_seen_at < $3`,
          [orgId, runnerId, new Date(atEpochMs)],
        );
      }),
  };
}
