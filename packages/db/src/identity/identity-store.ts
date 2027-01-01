import { createHash } from 'node:crypto';
import { passkeyAlreadyRegistered, type IdentityStore, type SignedInStore } from '@crewboard/app';
import type {
  Challenge,
  IdentityEvent,
  NewAccount,
  Passkey,
  SignUpDecision,
  StartedSession,
} from '@crewboard/domain';
import {
  assertNever,
  err,
  ok,
  type CancellationSignal,
  type ChallengeId,
  type UserId,
} from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore, NewEvent } from '../events/event-store.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  withUserTransaction,
  type OrgTransaction,
  type QueryRunner,
  type TransactionPool,
} from '../transaction.ts';
import {
  challengeColumns,
  challengeFrom,
  membershipFrom,
  passkeyColumns,
  passkeyFrom,
  personFrom,
  roleField,
  sessionColumns,
  sessionFrom,
} from './rows.ts';

/** Only this hash of a session token is ever stored. */
function tokenHash(token: Uint8Array): Buffer {
  return createHash('sha256').update(token).digest();
}

/** How many expired challenges each new challenge clears away, so the table stays small. */
const expiredChallengeBatch = 100;

// No FOR UPDATE: locking rows needs UPDATE, which the application has no other use for on this
// table. A concurrent cleanup that picks the same rows waits, then finds them gone.
const deleteExpiredChallengesSql = `
  DELETE FROM webauthn_challenges
  WHERE id IN (
    SELECT id FROM webauthn_challenges
    WHERE expires_at <= $1
    ORDER BY expires_at
    LIMIT ${String(expiredChallengeBatch)}
  )`;

async function saveChallenge(runner: QueryRunner, challenge: Challenge, nowMs: number) {
  await runner.query(deleteExpiredChallengesSql, [new Date(nowMs)]);
  const ceremony = challenge.ceremony;
  const bound = ((): { readonly userId: UserId | null; readonly displayName: string | null } => {
    switch (ceremony.kind) {
      case 'sign-up':
        return { userId: ceremony.userId, displayName: ceremony.displayName };
      case 'sign-in':
        return { userId: null, displayName: null };
      case 'add-passkey':
        return { userId: ceremony.userId, displayName: null };
      default:
        return assertNever(ceremony);
    }
  })();
  await runner.query(
    `INSERT INTO webauthn_challenges (id, challenge, ceremony, user_id, display_name, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      challenge.id,
      Buffer.from(challenge.bytes),
      ceremony.kind,
      bound.userId,
      bound.displayName,
      new Date(challenge.expiresAtEpochMs),
    ],
  );
}

/** Deleting the row is what makes a challenge single-use, even under concurrent requests. */
async function takeChallenge(runner: QueryRunner, id: ChallengeId) {
  const taken = await runner.query(
    `DELETE FROM webauthn_challenges WHERE id = $1 RETURNING ${challengeColumns}`,
    [id],
  );
  const row = taken.rows[0];
  return row === undefined ? undefined : challengeFrom(row);
}

async function findPerson(runner: QueryRunner, userId: UserId) {
  const found = await runner.query('SELECT id, display_name FROM users WHERE id = $1', [userId]);
  const row = found.rows[0];
  return row === undefined ? undefined : personFrom(row);
}

/** Inserts the passkey unless its credential ID is registered already; says which happened. */
async function insertPasskey(runner: QueryRunner, passkey: Passkey): Promise<boolean> {
  const inserted = await runner.query(
    `INSERT INTO passkey_credentials (${passkeyColumns})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (credential_id) DO NOTHING
     RETURNING id`,
    [
      passkey.id,
      passkey.userId,
      Buffer.from(passkey.credentialId),
      Buffer.from(passkey.publicKey),
      passkey.signCount,
      [...passkey.transports],
      new Date(passkey.createdAtEpochMs),
      passkey.lastUsedAtEpochMs === null ? null : new Date(passkey.lastUsedAtEpochMs),
    ],
  );
  return inserted.rows.length === 1;
}

async function insertSession(runner: QueryRunner, started: StartedSession) {
  const { session } = started;
  await runner.query(
    `INSERT INTO sessions (id, token_hash, user_id, passkey_id, created_at, last_seen_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      session.id,
      tokenHash(started.token),
      session.userId,
      session.passkeyId,
      new Date(session.createdAtEpochMs),
      new Date(session.lastSeenAtEpochMs),
      new Date(session.expiresAtEpochMs),
    ],
  );
}

/**
 * Inserts a new person with their first passkey and session; false if the passkey is registered to
 * anyone. The transaction must then be rolled back, since the person was inserted before it.
 */
export async function insertAccount(
  runner: QueryRunner,
  { user, passkey }: NewAccount,
  started: StartedSession,
): Promise<boolean> {
  await runner.query('INSERT INTO users (id, display_name, created_at) VALUES ($1, $2, $3)', [
    user.id,
    user.displayName,
    new Date(user.createdAtEpochMs),
  ]);
  if (!(await insertPasskey(runner, passkey))) {
    return false;
  }
  await insertSession(runner, started);
  return true;
}

/** The stored form of a sign-up event: a dotted type and a payload with snake-case keys. */
export function storedEvent(event: IdentityEvent, traceId: string, actor: UserId): NewEvent {
  const base = { version: event.version, actor: { kind: 'user', userId: actor }, traceId } as const;
  switch (event.type) {
    case 'OrganizationCreated':
      return {
        ...base,
        type: 'organization.created',
        payload: { org_id: event.payload.orgId, created_by: event.payload.createdBy },
      };
    case 'MemberAdded':
      return {
        ...base,
        type: 'member.added',
        payload: {
          org_id: event.payload.orgId,
          user_id: event.payload.userId,
          role: event.payload.role,
        },
      };
    default:
      return assertNever(event);
  }
}

/** Thrown inside a sign-up transaction to roll it back when the passkey is already registered. */
class PasskeyTaken extends Error {}

export interface IdentityStoreDeps {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The current time, for clearing expired challenges. */
  readonly clock: { nowEpochMs(): number };
  /** The longest one operation may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}

/** The Postgres `IdentityStore`. Each operation runs in a transaction of its own. */
export function createIdentityStore(deps: IdentityStoreDeps): IdentityStore {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  /** Runs `run` with a signal that aborts with the caller's, or after `timeoutMs`. */
  const within = <T>(
    signal: CancellationSignal,
    run: (abortSignal: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    withAbortSignal(signal, (caller) =>
      run(AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)])),
    );
  const asNobody = <T>(
    signal: CancellationSignal,
    work: (runner: QueryRunner) => Promise<T>,
  ): Promise<T> =>
    within(signal, (abortSignal) =>
      withUserTransaction(deps.pool, undefined, work, { signal: abortSignal }),
    );

  return {
    saveChallenge: (challenge, signal) =>
      asNobody(signal, (runner) => saveChallenge(runner, challenge, deps.clock.nowEpochMs())),
    takeChallenge: (id, signal) => asNobody(signal, (runner) => takeChallenge(runner, id)),

    signUp: async (decision: SignUpDecision, started, traceId, signal) => {
      try {
        await within(signal, (abortSignal) =>
          withOrgTransaction(
            deps.pool,
            decision.organization.id,
            async (transaction) => {
              const runner = queryRunnerOf(transaction);
              if (!(await insertAccount(runner, decision, started))) {
                throw new PasskeyTaken();
              }
              await runner.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [
                decision.organization.id,
                decision.organization.name,
              ]);
              await runner.query(
                'INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)',
                [decision.membership.orgId, decision.membership.userId, decision.membership.role],
              );
              for (const event of decision.events) {
                const appended = await deps.eventStore.append(
                  transaction,
                  storedEvent(event, traceId, decision.user.id),
                );
                if (!appended.ok) {
                  throw new Error(appended.error.message);
                }
              }
            },
            { signal: abortSignal },
          ),
        );
        return ok(undefined);
      } catch (error) {
        if (error instanceof PasskeyTaken) {
          return err(passkeyAlreadyRegistered);
        }
        throw error;
      }
    },

    findPasskey: (credentialId, signal) =>
      asNobody(signal, async (runner) => {
        const found = await runner.query(
          `SELECT ${passkeyColumns} FROM passkey_credentials WHERE credential_id = $1`,
          [Buffer.from(credentialId)],
        );
        const row = found.rows[0];
        return row === undefined ? undefined : passkeyFrom(row);
      }),

    recordSignIn: ({ passkey, signCount, started }, signal) =>
      asNobody(signal, async (runner) => {
        await runner.query(
          'UPDATE passkey_credentials SET sign_count = $2, last_used_at = $3 WHERE id = $1',
          [passkey.id, signCount, new Date(started.session.createdAtEpochMs)],
        );
        await insertSession(runner, started);
      }),

    findSession: (token, signal) =>
      asNobody(signal, async (runner) => {
        const found = await runner.query(
          `SELECT ${sessionColumns} FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL`,
          [tokenHash(token)],
        );
        const row = found.rows[0];
        return row === undefined ? undefined : sessionFrom(row);
      }),

    recordActivity: (sessionId, atEpochMs, signal) =>
      asNobody(signal, async (runner) => {
        await runner.query(
          `UPDATE sessions SET last_seen_at = greatest(last_seen_at, $2)
           WHERE id = $1 AND revoked_at IS NULL`,
          [sessionId, new Date(atEpochMs)],
        );
      }),

    roleOf: (orgId, userId, signal) =>
      within(signal, (abortSignal) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          async (transaction) => {
            const found = await queryRunnerOf(transaction).query(
              'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
              [orgId, userId],
            );
            const row = found.rows[0];
            return row === undefined ? undefined : roleField(row, 'role');
          },
          { signal: abortSignal },
        ),
      ),

    findPerson: (userId, signal) => asNobody(signal, (runner) => findPerson(runner, userId)),

    organizationsOf: (userId, signal) =>
      within(signal, (abortSignal) =>
        withUserTransaction(
          deps.pool,
          userId,
          async (runner) => {
            const found = await runner.query(
              `SELECT membership.org_id, organization.name, membership.role
             FROM memberships AS membership
             JOIN organizations AS organization ON organization.id = membership.org_id
             WHERE membership.user_id = $1
             ORDER BY membership.created_at, membership.org_id`,
              [userId],
            );
            return found.rows.map(membershipFrom);
          },
          { signal: abortSignal },
        ),
      ),

    passkeysOf: (userId, signal) =>
      asNobody(signal, async (runner) => {
        const found = await runner.query(
          `SELECT ${passkeyColumns} FROM passkey_credentials
           WHERE user_id = $1 ORDER BY created_at, id`,
          [userId],
        );
        return found.rows.map(passkeyFrom);
      }),

    revokeSession: (token, atEpochMs, signal) =>
      asNobody(signal, async (runner) => {
        await runner.query(
          'UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL',
          [tokenHash(token), new Date(atEpochMs)],
        );
      }),
  };
}

/**
 * The Postgres `SignedInStore`, inside `transaction`: the transaction of the write route that
 * also stores the request's idempotency record.
 */
export function signedInStoreIn(
  transaction: OrgTransaction,
  clock: { nowEpochMs(): number },
): SignedInStore {
  const runner = queryRunnerOf(transaction);
  return {
    saveChallenge: (challenge) => saveChallenge(runner, challenge, clock.nowEpochMs()),
    takeChallenge: (id) => takeChallenge(runner, id),
    findPerson: (userId) => findPerson(runner, userId),
    lockPasskeysOf: async (userId) => {
      const found = await runner.query(
        `SELECT ${passkeyColumns} FROM passkey_credentials
         WHERE user_id = $1 ORDER BY created_at, id FOR UPDATE`,
        [userId],
      );
      return found.rows.map(passkeyFrom);
    },
    addPasskey: async (passkey) =>
      (await insertPasskey(runner, passkey)) ? ok(undefined) : err(passkeyAlreadyRegistered),
    removePasskey: async (passkey, atEpochMs) => {
      await runner.query(
        'UPDATE sessions SET revoked_at = $2 WHERE passkey_id = $1 AND revoked_at IS NULL',
        [passkey.id, new Date(atEpochMs)],
      );
      await runner.query('DELETE FROM passkey_credentials WHERE id = $1 AND user_id = $2', [
        passkey.id,
        passkey.userId,
      ]);
    },
  };
}
