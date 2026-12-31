import { createHash } from 'node:crypto';
import type { IdentityStore } from '@crewboard/app';
import {
  decideSignUp,
  eventCatalogue,
  issueChallenge,
  newPasskey,
  parseDisplayName,
  startSession,
  type RegisteredCredential,
  type SignUpDecision,
  type StartedSession,
} from '@crewboard/domain';
import { UserId, type OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { verifyChain } from '../events/chain-verifier.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { withOrgTransaction } from '../transaction.ts';
import { createIdentityStore, signedInStoreIn } from './identity-store.ts';

const clock = createManualClock({ startEpochMs: 1_796_000_000_000 });
const random = createSeededRandom(20);
const ids = createSeededIdGenerator(clock, random);
const deps = { clock, ids, random };
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
/** A caller's signal that never aborts. */
const signal = new AbortController().signal;

let postgres: TestPostgres;
let store: IdentityStore;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  store = createIdentityStore({
    pool: postgres.app,
    eventStore: createEventStore({ clock, ids, catalogue: eventCatalogue }),
    clock,
  });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

let nextCredential = 1;

/** A credential no other test uses, from a throwaway example authenticator. */
function aCredential(): RegisteredCredential {
  nextCredential += 1;
  return {
    credentialId: new Uint8Array(16).fill(nextCredential),
    publicKey: new Uint8Array(77).fill(nextCredential),
    signCount: 0,
    transports: ['internal', 'hybrid'],
  };
}

function aSignUpDecision(credential = aCredential()): SignUpDecision {
  const displayName = parseDisplayName('Example Person');
  if (!displayName.ok) {
    throw new Error(displayName.error.message);
  }
  const ceremony = {
    kind: 'sign-up',
    userId: UserId.generate(ids),
    displayName: displayName.value,
  } as const;
  return decideSignUp(deps, { ceremony, organizationName: undefined, credential });
}

async function aSignedUpPerson(): Promise<{
  readonly decision: SignUpDecision;
  readonly started: StartedSession;
}> {
  const decision = aSignUpDecision();
  const started = startSession(deps, {
    userId: decision.user.id,
    passkeyId: decision.passkey.id,
  });
  const stored = await store.signUp(decision, started, traceId, signal);
  if (!stored.ok) {
    throw new Error(stored.error.message);
  }
  return { decision, started };
}

const options = () => ({ signal: AbortSignal.timeout(10_000) });

function asMember<T>(orgId: OrgId, work: Parameters<typeof withOrgTransaction<T>>[2]) {
  return withOrgTransaction(postgres.app, orgId, work, options());
}

describe('the identity store', () => {
  describe('signing up', () => {
    it('writes the person, their passkey, their organization and their ownership together', async () => {
      const { decision } = await aSignedUpPerson();
      expect(await store.findPerson(decision.user.id, signal)).toEqual({
        id: decision.user.id,
        displayName: 'Example Person',
      });
      expect(await store.passkeysOf(decision.user.id, signal)).toEqual([decision.passkey]);
      expect(await store.findPasskey(decision.passkey.credentialId, signal)).toEqual(
        decision.passkey,
      );
      expect(await store.roleOf(decision.organization.id, decision.user.id, signal)).toBe('admin');
      expect(await store.organizationsOf(decision.user.id, signal)).toEqual([
        { orgId: decision.organization.id, name: 'Example Person', role: 'admin' },
      ]);
    });

    it("records the organization's first events in a chain that verifies", async () => {
      const { decision } = await aSignedUpPerson();
      const orgId = decision.organization.id;
      const stored = await postgres.owner.query(
        'SELECT type, payload FROM events WHERE org_id = $1 ORDER BY seq',
        [orgId],
      );
      expect(stored.rows).toEqual([
        {
          type: 'organization.created',
          payload: { org_id: orgId, created_by: decision.user.id },
        },
        {
          type: 'member.added',
          payload: { org_id: orgId, user_id: decision.user.id, role: 'admin' },
        },
      ]);
      const verified = await asMember(orgId, (transaction) => verifyChain(transaction));
      expect(verified.ok).toBe(true);
    });

    it('stores only a SHA-256 hash of the session token', async () => {
      const { started } = await aSignedUpPerson();
      const stored = await postgres.owner.query('SELECT token_hash FROM sessions WHERE id = $1', [
        started.session.id,
      ]);
      const expected = createHash('sha256').update(started.token).digest();
      expect(stored.rows).toEqual([{ token_hash: expected }]);
      expect(Buffer.from(started.token).equals(expected)).toBe(false);
      expect(await store.findSession(started.token, signal)).toEqual(started.session);
    });

    it('writes nothing when the passkey is registered already', async () => {
      const first = await aSignedUpPerson();
      const retry = aSignUpDecision({
        ...aCredential(),
        credentialId: first.decision.passkey.credentialId,
      });
      const started = startSession(deps, { userId: retry.user.id, passkeyId: retry.passkey.id });
      const stored = await store.signUp(retry, started, traceId, signal);
      expect(stored).toMatchObject({ ok: false, error: { code: 'PasskeyAlreadyRegistered' } });
      expect(await store.findPerson(retry.user.id, signal)).toBeUndefined();
      const organizations = await postgres.owner.query(
        'SELECT count(*)::int AS count FROM organizations WHERE id = $1',
        [retry.organization.id],
      );
      expect(organizations.rows).toEqual([{ count: 0 }]);
    });
  });

  describe('challenges', () => {
    it('can be taken once', async () => {
      const challenge = issueChallenge(deps, { kind: 'sign-in' });
      await store.saveChallenge(challenge, signal);
      expect(await store.takeChallenge(challenge.id, signal)).toEqual(challenge);
      expect(await store.takeChallenge(challenge.id, signal)).toBeUndefined();
    });

    it('keep the ceremony and the person they are bound to', async () => {
      const displayName = parseDisplayName('Example Person');
      if (!displayName.ok) {
        throw new Error(displayName.error.message);
      }
      const userId = UserId.generate(ids);
      for (const ceremony of [
        { kind: 'sign-up', userId, displayName: displayName.value },
        { kind: 'add-passkey', userId },
      ] as const) {
        const challenge = issueChallenge(deps, ceremony);
        await store.saveChallenge(challenge, signal);
        expect(await store.takeChallenge(challenge.id, signal)).toEqual(challenge);
      }
    });

    it('refuse a sign-in challenge bound to a person', async () => {
      const challenge = issueChallenge(deps, { kind: 'sign-in' });
      await expect(
        postgres.owner.query(
          `INSERT INTO webauthn_challenges (id, challenge, ceremony, user_id, expires_at)
           VALUES ($1, $2, 'sign-in', $3, now())`,
          [challenge.id, Buffer.from(challenge.bytes), UserId.generate(ids)],
        ),
      ).rejects.toThrow(/check constraint/);
    });

    it('are cleared away once expired, when a new one is saved', async () => {
      const old = issueChallenge(deps, { kind: 'sign-in' });
      await store.saveChallenge(old, signal);
      clock.advanceMs(5 * 60_000);
      await store.saveChallenge(issueChallenge(deps, { kind: 'sign-in' }), signal);
      const left = await postgres.owner.query('SELECT id FROM webauthn_challenges WHERE id = $1', [
        old.id,
      ]);
      expect(left.rows).toEqual([]);
    });
  });

  describe('sessions', () => {
    it('record activity and the sign-in that started them', async () => {
      const { decision } = await aSignedUpPerson();
      clock.advanceMs(1_000);
      const started = startSession(deps, {
        userId: decision.user.id,
        passkeyId: decision.passkey.id,
      });
      await store.recordSignIn({ passkey: decision.passkey, signCount: 7, started }, signal);
      const [passkey] = await store.passkeysOf(decision.user.id, signal);
      expect(passkey).toMatchObject({
        signCount: 7,
        lastUsedAtEpochMs: started.session.createdAtEpochMs,
      });
      clock.advanceMs(60_000);
      await store.recordActivity(started.session.id, clock.nowEpochMs(), signal);
      expect((await store.findSession(started.token, signal))?.lastSeenAtEpochMs).toBe(
        clock.nowEpochMs(),
      );
    });

    it('are never found once revoked', async () => {
      const { started } = await aSignedUpPerson();
      const { started: other } = await aSignedUpPerson();
      await store.revokeSession(started.token, clock.nowEpochMs(), signal);
      expect(await store.findSession(started.token, signal)).toBeUndefined();
      expect(await store.findSession(other.token, signal)).toEqual(other.session);
    });

    it('cannot be deleted by the application, only revoked', async () => {
      const { started } = await aSignedUpPerson();
      await expect(
        postgres.app.query('DELETE FROM sessions WHERE id = $1', [started.session.id]),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe("the application role's privileges", () => {
    const identityTables = ['passkey_credentials', 'sessions', 'webauthn_challenges'];

    it('are exactly what the identity store needs on each table', async () => {
      const tableGrants = await postgres.owner.query(
        `SELECT table_name AS table, privilege_type AS privilege
         FROM information_schema.role_table_grants
         WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = ANY($1)
         ORDER BY table_name, privilege_type`,
        [identityTables],
      );
      expect(tableGrants.rows).toEqual([
        { table: 'passkey_credentials', privilege: 'DELETE' },
        { table: 'passkey_credentials', privilege: 'INSERT' },
        { table: 'passkey_credentials', privilege: 'SELECT' },
        { table: 'sessions', privilege: 'INSERT' },
        { table: 'sessions', privilege: 'SELECT' },
        { table: 'webauthn_challenges', privilege: 'DELETE' },
        { table: 'webauthn_challenges', privilege: 'INSERT' },
        { table: 'webauthn_challenges', privilege: 'SELECT' },
      ]);
      const updatableColumns = await postgres.owner.query(
        `SELECT table_name AS table, column_name AS column
         FROM information_schema.column_privileges
         WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = ANY($1)
           AND privilege_type = 'UPDATE'
         ORDER BY table_name, column_name`,
        [identityTables],
      );
      expect(updatableColumns.rows).toEqual([
        { table: 'passkey_credentials', column: 'last_used_at' },
        { table: 'passkey_credentials', column: 'sign_count' },
        { table: 'sessions', column: 'last_seen_at' },
        { table: 'sessions', column: 'revoked_at' },
      ]);
    });

    it('cannot change who a passkey or session belongs to, or what proves it', async () => {
      const { decision, started } = await aSignedUpPerson();
      for (const [sql, id] of [
        [
          'UPDATE passkey_credentials SET public_key = public_key WHERE id = $1',
          decision.passkey.id,
        ],
        ['UPDATE passkey_credentials SET user_id = user_id WHERE id = $1', decision.passkey.id],
        ['UPDATE sessions SET expires_at = expires_at WHERE id = $1', started.session.id],
        ['UPDATE sessions SET token_hash = token_hash WHERE id = $1', started.session.id],
        [
          'UPDATE webauthn_challenges SET expires_at = expires_at WHERE id = $1',
          started.session.id,
        ],
      ] as const) {
        await expect(postgres.app.query(sql, [id]), sql).rejects.toThrow(/permission denied/);
      }
    });

    it('can still remove a passkey, which ends its sessions through the foreign key', async () => {
      const { decision } = await aSignedUpPerson();
      const second = newPasskey(deps, decision.user.id, aCredential());
      await asMember(decision.organization.id, (transaction) =>
        signedInStoreIn(transaction, clock).addPasskey(second),
      );
      const withSecond = startSession(deps, { userId: decision.user.id, passkeyId: second.id });
      await store.recordSignIn({ passkey: second, signCount: 1, started: withSecond }, signal);
      await asMember(decision.organization.id, (transaction) =>
        signedInStoreIn(transaction, clock).removePasskey(second, clock.nowEpochMs()),
      );
      const session = await postgres.owner.query(
        'SELECT passkey_id, revoked_at IS NOT NULL AS revoked FROM sessions WHERE id = $1',
        [withSecond.session.id],
      );
      expect(session.rows).toEqual([{ passkey_id: null, revoked: true }]);
    });
  });

  describe('memberships', () => {
    it("are visible to the person who holds them, and nobody else's are", async () => {
      const first = await aSignedUpPerson();
      const second = await aSignedUpPerson();
      expect(await store.organizationsOf(first.decision.user.id, signal)).toEqual([
        expect.objectContaining({ orgId: first.decision.organization.id }),
      ]);
      expect(
        await store.roleOf(second.decision.organization.id, first.decision.user.id, signal),
      ).toBe(undefined);
    });
  });

  describe('passkeys of a signed-in person', () => {
    it('refuse a credential registered already, writing nothing', async () => {
      const { decision } = await aSignedUpPerson();
      const duplicate = newPasskey(deps, decision.user.id, {
        ...aCredential(),
        credentialId: decision.passkey.credentialId,
      });
      const added = await asMember(decision.organization.id, (transaction) =>
        signedInStoreIn(transaction, clock).addPasskey(duplicate),
      );
      expect(added).toMatchObject({ ok: false, error: { code: 'PasskeyAlreadyRegistered' } });
      expect(await store.passkeysOf(decision.user.id, signal)).toHaveLength(1);
    });

    it('when removed, revoke the sessions they signed in and leave the others', async () => {
      const { decision, started } = await aSignedUpPerson();
      const orgId = decision.organization.id;
      const second = newPasskey(deps, decision.user.id, aCredential());
      await asMember(orgId, (transaction) =>
        signedInStoreIn(transaction, clock).addPasskey(second),
      );
      const withSecond = startSession(deps, { userId: decision.user.id, passkeyId: second.id });
      await store.recordSignIn({ passkey: second, signCount: 1, started: withSecond }, signal);

      await asMember(orgId, async (transaction) => {
        const signedIn = signedInStoreIn(transaction, clock);
        expect(await signedIn.lockPasskeysOf(decision.user.id)).toHaveLength(2);
        await signedIn.removePasskey(second, clock.nowEpochMs());
      });

      expect(await store.passkeysOf(decision.user.id, signal)).toEqual([decision.passkey]);
      expect(await store.findSession(withSecond.token, signal)).toBeUndefined();
      expect(await store.findSession(started.token, signal)).toEqual(started.session);
    });
  });
});

describe('the identity store, when its caller cancels', () => {
  it("stops the operation with the caller's reason, writing nothing", async () => {
    const caller = new AbortController();
    const reason = new Error('The request was cancelled.');
    caller.abort(reason);
    const challenge = issueChallenge(deps, { kind: 'sign-in' });

    await expect(store.saveChallenge(challenge, caller.signal)).rejects.toBe(reason);
    expect(await store.takeChallenge(challenge.id, signal)).toBeUndefined();
  });

  it('stops a sign-up cancelled after it started, creating nobody', async () => {
    const caller = new AbortController();
    const reason = new Error('The client disconnected.');
    const decision = aSignUpDecision();
    const started = startSession(deps, {
      userId: decision.user.id,
      passkeyId: decision.passkey.id,
    });

    const signingUp = store.signUp(decision, started, traceId, caller.signal);
    caller.abort(reason);

    await expect(signingUp).rejects.toBe(reason);
    expect(await store.findPerson(decision.user.id, signal)).toBeUndefined();
  });
});
