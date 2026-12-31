import { parseOrganizationName, sessionIdleTimeoutMs, sessionLifetimeMs } from '@crewboard/domain';
import {
  ChallengeId,
  OrgId,
  PasskeyId,
  type CancellationSignal,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type RecordingTracer,
} from '../testing.ts';
import { errorCodeAttribute } from '../tracing.ts';
import { beginAddPasskey, completeAddPasskey, listPasskeys, removePasskey } from './passkeys.ts';
import { checkMember, describeMe, resolveMember, resolveSession, signOut } from './sessions.ts';
import { beginSignIn, completeSignIn } from './sign-in.ts';
import { beginSignUp, completeSignUp, type SignedUp } from './sign-up.ts';
import { aCredentialId, aFakeVerifier, exampleTraceId, type FakeVerifier } from './test-support.ts';

let store: InMemoryIdentityStore;
let verifier: FakeVerifier;
let tracer: RecordingTracer;
let deps: ReturnType<typeof someDeps>;
/** A caller's signal that never aborts. */
const { signal } = createManualCancellation();

function someDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(7);
  return { clock, random, ids: createSeededIdGenerator(clock, random), store, verifier, tracer };
}

beforeEach(() => {
  store = createInMemoryIdentityStore();
  verifier = aFakeVerifier();
  tracer = createRecordingTracer();
  deps = someDeps();
});

function expectOk<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

/** Signs up a new person with the passkey `fill`, and returns what sign-up created. */
async function aSignedUpPerson(fill = 1, displayName = 'Example Person') {
  const begun = expectOk(await beginSignUp(deps, { displayName }, signal));
  return expectOk(
    await completeSignUp(
      deps,
      {
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(fill), valid: true },
        traceId: exampleTraceId,
      },
      signal,
    ),
  );
}

async function aSignIn(fill: number, options: { valid?: boolean; signCount?: number } = {}) {
  const challenge = await beginSignIn(deps, signal);
  return completeSignIn(
    deps,
    {
      challengeId: challenge.id,
      assertion: {
        credentialId: aCredentialId(fill),
        valid: options.valid ?? true,
        signCount: options.signCount ?? 1,
      },
    },
    signal,
  );
}

describe('signing up', () => {
  it('asks only for a display name, and binds the new person to the challenge', async () => {
    const begun = expectOk(await beginSignUp(deps, { displayName: '  Example Person ' }, signal));
    expect(begun.person.displayName).toBe('Example Person');
    expect(begun.challenge.ceremony).toEqual({
      kind: 'sign-up',
      userId: begun.person.id,
      displayName: 'Example Person',
    });
    expect(store.state.challenges.get(begun.challenge.id)).toEqual(begun.challenge);
    expect(store.state.people.size).toBe(0);
  });

  it('refuses an invalid display name without issuing a challenge', async () => {
    const begun = await beginSignUp(deps, { displayName: ' ' }, signal);
    expect(begun).toMatchObject({ ok: false, error: { code: 'InvalidName' } });
    expect(store.state.challenges.size).toBe(0);
  });

  it('creates the person, their passkey and their organization, which they own, and signs them in', async () => {
    const signedUp = await aSignedUpPerson();
    expect(store.state.people.get(signedUp.person.id)).toEqual(signedUp.person);
    expect(signedUp.organization).toEqual({
      orgId: expect.any(String) as unknown,
      name: 'Example Person',
      role: 'admin',
    });
    expect(await store.roleOf(signedUp.organization.orgId, signedUp.person.id, signal)).toBe(
      'admin',
    );
    expect(await store.passkeysOf(signedUp.person.id, signal)).toHaveLength(1);
    expect(store.state.events.get(signedUp.organization.orgId)).toEqual([
      'OrganizationCreated',
      'MemberAdded',
    ]);
    expect(await store.findSession(signedUp.started.token, signal)).toEqual(
      signedUp.started.session,
    );
  });

  it('names the organization as asked', async () => {
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Example Person' }, signal));
    const signedUp = expectOk(
      await completeSignUp(
        deps,
        {
          challengeId: begun.challenge.id,
          registration: { credentialId: aCredentialId(1), valid: true },
          organizationName: 'Example Org',
          traceId: exampleTraceId,
        },
        signal,
      ),
    );
    expect(signedUp.organization.name).toBe('Example Org');
  });

  it('refuses an invalid organization name before using up the challenge', async () => {
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Example Person' }, signal));
    const refused = await completeSignUp(
      deps,
      {
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(1), valid: true },
        organizationName: '',
        traceId: exampleTraceId,
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { field: 'organizationName' } });
    expect(store.state.challenges.has(begun.challenge.id)).toBe(true);
  });

  it('tells a retried sign-up to sign in instead, and never creates a second account', async () => {
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Example Person' }, signal));
    const request = {
      challengeId: begun.challenge.id,
      registration: { credentialId: aCredentialId(1), valid: true },
      traceId: exampleTraceId,
    };
    expectOk(await completeSignUp(deps, request, signal));
    const retried = await completeSignUp(deps, request, signal);
    expect(retried).toEqual({
      ok: false,
      error: {
        code: 'PasskeyAlreadyRegistered',
        message: 'This passkey is already registered. Sign in with it instead.',
      },
    });
    expect(store.state.people.size).toBe(1);
    expect(store.state.organizations.size).toBe(1);
  });

  it('refuses a passkey already registered to someone, even with a fresh challenge', async () => {
    await aSignedUpPerson(1);
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Another Person' }, signal));
    const refused = await completeSignUp(
      deps,
      {
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(1), valid: true },
        traceId: exampleTraceId,
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'PasskeyAlreadyRegistered' } });
    expect(store.state.challenges.has(begun.challenge.id)).toBe(false);
    expect(store.state.people.size).toBe(1);
  });

  it('refuses a sign-up that loses a race for the same passkey', async () => {
    await aSignedUpPerson(1);
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Another Person' }, signal));
    // Another request registers the passkey between the check and the write.
    const racing = { ...deps, store: { ...store, findPasskey: () => Promise.resolve(undefined) } };
    const refused = await completeSignUp(
      racing,
      {
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(1), valid: true },
        traceId: exampleTraceId,
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'PasskeyAlreadyRegistered' } });
    expect(store.state.people.size).toBe(1);
  });

  it('refuses a registration the verifier rejects, and uses up the challenge', async () => {
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Example Person' }, signal));
    const refused = await completeSignUp(
      deps,
      {
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(1), valid: false },
        traceId: exampleTraceId,
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'PasskeyRejected' } });
    expect(store.state.challenges.size).toBe(0);
    expect(store.state.people.size).toBe(0);
  });

  it('refuses a sign-in challenge', async () => {
    const challenge = await beginSignIn(deps, signal);
    const refused = await completeSignUp(
      deps,
      {
        challengeId: challenge.id,
        registration: { credentialId: aCredentialId(1), valid: true },
        traceId: exampleTraceId,
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { reason: 'wrong-ceremony' } });
    expect(verifier.seen).toHaveLength(0);
  });

  it('refuses a challenge older than five minutes', async () => {
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Example Person' }, signal));
    deps.clock.advanceMs(5 * 60_000);
    const refused = await completeSignUp(
      deps,
      {
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(1), valid: true },
        traceId: exampleTraceId,
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { reason: 'expired' } });
  });
});

describe('signing in', () => {
  it('issues a challenge for any passkey, without asking who is signing in', async () => {
    const challenge = await beginSignIn(deps, signal);
    expect(challenge.ceremony).toEqual({ kind: 'sign-in' });
    expect(store.state.challenges.get(challenge.id)).toEqual(challenge);
  });

  it('signs in with a registered passkey and records its new counter', async () => {
    const signedUp = await aSignedUpPerson(1);
    deps.clock.advanceMs(1_000);
    const signedIn = expectOk(await aSignIn(1, { signCount: 5 }));
    expect(signedIn.person).toEqual(signedUp.person);
    const [passkey] = await store.passkeysOf(signedUp.person.id, signal);
    expect(passkey).toMatchObject({ signCount: 5, lastUsedAtEpochMs: deps.clock.nowEpochMs() });
    expect(await store.findSession(signedIn.started.token, signal)).toEqual(
      signedIn.started.session,
    );
  });

  it('starts a new session on every sign-in', async () => {
    const signedUp = await aSignedUpPerson(1);
    const first = expectOk(await aSignIn(1));
    const second = expectOk(await aSignIn(1));
    const ids = [signedUp.started, first.started, second.started].map((s) => s.session.id);
    expect(new Set(ids).size).toBe(3);
    expect(first.started.token).not.toEqual(second.started.token);
  });

  it('gives the same answer for an unknown passkey and a bad signature', async () => {
    await aSignedUpPerson(1);
    const unknown = await aSignIn(9);
    const forged = await aSignIn(1, { valid: false });
    const failure = {
      ok: false,
      error: {
        code: 'SignInFailed',
        message: 'Signing in with this passkey failed. Try again, or use another passkey.',
      },
    };
    expect(unknown).toEqual(failure);
    expect(forged).toEqual(failure);
  });

  it('refuses a challenge used twice', async () => {
    await aSignedUpPerson(1);
    const challenge = await beginSignIn(deps, signal);
    const assertion = { credentialId: aCredentialId(1), valid: true, signCount: 1 };
    expectOk(await completeSignIn(deps, { challengeId: challenge.id, assertion }, signal));
    const replayed = await completeSignIn(deps, { challengeId: challenge.id, assertion }, signal);
    expect(replayed).toMatchObject({ ok: false, error: { reason: 'unknown' } });
  });

  it('refuses a sign-up challenge', async () => {
    await aSignedUpPerson(1);
    const begun = expectOk(await beginSignUp(deps, { displayName: 'Another Person' }, signal));
    const refused = await completeSignIn(
      deps,
      {
        challengeId: begun.challenge.id,
        assertion: { credentialId: aCredentialId(1), valid: true, signCount: 1 },
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { reason: 'wrong-ceremony' } });
  });

  it('refuses an unknown challenge', async () => {
    const refused = await completeSignIn(
      deps,
      {
        challengeId: ChallengeId.generate(deps.ids),
        assertion: { credentialId: aCredentialId(1), valid: true, signCount: 1 },
      },
      signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'ChallengeInvalid' } });
  });
});

describe('sessions', () => {
  it('resolves an active session', async () => {
    const { started } = await aSignedUpPerson();
    expect(await resolveSession(deps, started.token, signal)).toEqual({
      ok: true,
      value: started.session,
    });
  });

  it('refuses an unknown token', async () => {
    expect(await resolveSession(deps, new Uint8Array(32), signal)).toEqual({
      ok: false,
      error: { code: 'Unauthenticated', message: 'Sign in to continue.' },
    });
  });

  it('records activity at most once a minute, which keeps an active session alive', async () => {
    const { started } = await aSignedUpPerson();
    deps.clock.advanceMs(59_000);
    await resolveSession(deps, started.token, signal);
    expect((await store.findSession(started.token, signal))?.lastSeenAtEpochMs).toBe(
      started.session.lastSeenAtEpochMs,
    );
    deps.clock.advanceMs(1_000);
    await resolveSession(deps, started.token, signal);
    expect((await store.findSession(started.token, signal))?.lastSeenAtEpochMs).toBe(
      deps.clock.nowEpochMs(),
    );
    deps.clock.advanceMs(sessionIdleTimeoutMs - 1);
    expect((await resolveSession(deps, started.token, signal)).ok).toBe(true);
  });

  it('ends a session left idle', async () => {
    const { started } = await aSignedUpPerson();
    deps.clock.advanceMs(sessionIdleTimeoutMs);
    expect((await resolveSession(deps, started.token, signal)).ok).toBe(false);
  });

  it('ends a session after its lifetime, even while it is used', async () => {
    const { started } = await aSignedUpPerson();
    for (let elapsed = 0; elapsed < sessionLifetimeMs; elapsed += sessionIdleTimeoutMs / 2) {
      expect((await resolveSession(deps, started.token, signal)).ok).toBe(true);
      deps.clock.advanceMs(sessionIdleTimeoutMs / 2);
    }
    expect((await resolveSession(deps, started.token, signal)).ok).toBe(false);
  });

  it('ends a session on sign-out, and signing out again changes nothing', async () => {
    const { started } = await aSignedUpPerson();
    await signOut(deps, started.token, signal);
    await signOut(deps, started.token, signal);
    expect((await resolveSession(deps, started.token, signal)).ok).toBe(false);
  });

  it('resolves a member of the selected organization with their role', async () => {
    const { started, organization } = await aSignedUpPerson();
    expect(
      await resolveMember(deps, { token: started.token, orgId: organization.orgId }, signal),
    ).toEqual({
      ok: true,
      value: { session: started.session, role: 'admin' },
    });
  });

  it('refuses a person who is not a member of the selected organization', async () => {
    const { started } = await aSignedUpPerson(1);
    const other = await aSignedUpPerson(2, 'Another Person');
    expect(
      await resolveMember(deps, { token: started.token, orgId: other.organization.orgId }, signal),
    ).toEqual({
      ok: false,
      error: { code: 'NotAMember', message: 'You are not a member of this organization.' },
    });
  });

  it('refuses a member request without a session', async () => {
    const { organization } = await aSignedUpPerson();
    const resolved = await resolveMember(
      deps,
      {
        token: new Uint8Array(32),
        orgId: organization.orgId,
      },
      signal,
    );
    expect(resolved).toMatchObject({ ok: false, error: { code: 'Unauthenticated' } });
  });

  it('checks a member again without recording activity, so the session still idles out', async () => {
    const { started, organization } = await aSignedUpPerson();
    const input = { token: started.token, orgId: organization.orgId };
    deps.clock.advanceMs(sessionIdleTimeoutMs - 1);
    expect(await checkMember(deps, input, signal)).toEqual({
      ok: true,
      value: { session: started.session, role: 'admin' },
    });
    expect((await store.findSession(started.token, signal))?.lastSeenAtEpochMs).toBe(
      started.session.lastSeenAtEpochMs,
    );
    deps.clock.advanceMs(1);
    expect(await checkMember(deps, input, signal)).toMatchObject({
      ok: false,
      error: { code: 'Unauthenticated' },
    });
  });

  it('refuses on a check of a person who is not a member', async () => {
    const { started } = await aSignedUpPerson(1);
    const other = await aSignedUpPerson(2, 'Another Person');
    expect(
      await checkMember(deps, { token: started.token, orgId: other.organization.orgId }, signal),
    ).toMatchObject({ ok: false, error: { code: 'NotAMember' } });
  });

  it('describes the signed-in person and every organization they belong to', async () => {
    const { started, person, organization } = await aSignedUpPerson();
    const otherOrg = OrgId.generate(deps.ids);
    const name = parseOrganizationName('Example Team');
    if (!name.ok) {
      throw new Error(name.error.message);
    }
    store.addMembership(otherOrg, name.value, person.id, 'member');
    expect(await describeMe(deps, started.session, signal)).toEqual({
      person,
      organizations: [organization, { orgId: otherOrg, name: 'Example Team', role: 'member' }],
    });
  });
});

describe('passkeys', () => {
  async function anAddedPasskey(userId: UserId, fill: number) {
    const begun = await beginAddPasskey(deps, userId);
    return completeAddPasskey(deps, {
      userId,
      challengeId: begun.challenge.id,
      registration: { credentialId: aCredentialId(fill), valid: true },
    });
  }

  it('starts adding a passkey with a challenge bound to the person, listing their passkeys', async () => {
    const { person } = await aSignedUpPerson(1);
    const begun = await beginAddPasskey(deps, person.id);
    expect(begun.person).toEqual(person);
    expect(begun.challenge.ceremony).toEqual({ kind: 'add-passkey', userId: person.id });
    expect(begun.existing.map((passkey) => passkey.credentialId)).toEqual([aCredentialId(1)]);
  });

  it('adds a passkey and lists it after the first', async () => {
    const { person } = await aSignedUpPerson(1);
    deps.clock.advanceMs(1_000);
    const added = expectOk(await anAddedPasskey(person.id, 2));
    expect(added.userId).toBe(person.id);
    const listed = await listPasskeys(deps, person.id, signal);
    expect(listed.map((passkey) => passkey.credentialId)).toEqual([
      aCredentialId(1),
      aCredentialId(2),
    ]);
  });

  it('refuses a challenge issued to someone else', async () => {
    const first = await aSignedUpPerson(1);
    const second = await aSignedUpPerson(2, 'Another Person');
    const begun = await beginAddPasskey(deps, first.person.id);
    const refused = await completeAddPasskey(deps, {
      userId: second.person.id,
      challengeId: begun.challenge.id,
      registration: { credentialId: aCredentialId(3), valid: true },
    });
    expect(refused).toMatchObject({ ok: false, error: { reason: 'wrong-ceremony' } });
  });

  it('refuses a passkey registered already', async () => {
    const { person } = await aSignedUpPerson(1);
    expect(await anAddedPasskey(person.id, 1)).toMatchObject({
      ok: false,
      error: { code: 'PasskeyAlreadyRegistered' },
    });
  });

  it('refuses a registration the verifier rejects', async () => {
    const { person } = await aSignedUpPerson(1);
    const begun = await beginAddPasskey(deps, person.id);
    const refused = await completeAddPasskey(deps, {
      userId: person.id,
      challengeId: begun.challenge.id,
      registration: { credentialId: aCredentialId(2), valid: false },
    });
    expect(refused).toMatchObject({ ok: false, error: { code: 'PasskeyRejected' } });
    expect(await listPasskeys(deps, person.id, signal)).toHaveLength(1);
  });

  it('refuses to remove the last passkey', async () => {
    const { person } = await aSignedUpPerson(1);
    const [only] = await listPasskeys(deps, person.id, signal);
    if (only === undefined) {
      throw new Error('Expected a passkey.');
    }
    expect(await removePasskey(deps, { userId: person.id, passkeyId: only.id })).toMatchObject({
      ok: false,
      error: { code: 'LastPasskey' },
    });
    expect(await listPasskeys(deps, person.id, signal)).toHaveLength(1);
  });

  it('removes a passkey and ends the sessions it signed in, but not the others', async () => {
    const signedUp = await aSignedUpPerson(1);
    const added = expectOk(await anAddedPasskey(signedUp.person.id, 2));
    const withAdded = expectOk(await aSignIn(2));
    const removed = await removePasskey(deps, {
      userId: signedUp.person.id,
      passkeyId: added.id,
    });
    expect(removed).toEqual({ ok: true, value: undefined });
    expect(await listPasskeys(deps, signedUp.person.id, signal)).toHaveLength(1);
    expect((await resolveSession(deps, withAdded.started.token, signal)).ok).toBe(false);
    expect((await resolveSession(deps, signedUp.started.token, signal)).ok).toBe(true);
  });

  it('refuses to remove a passkey the person does not have', async () => {
    const first = await aSignedUpPerson(1);
    const second = await aSignedUpPerson(2, 'Another Person');
    const [theirs] = await listPasskeys(deps, second.person.id, signal);
    if (theirs === undefined) {
      throw new Error('Expected a passkey.');
    }
    await anAddedPasskey(first.person.id, 3);
    expect(
      await removePasskey(deps, { userId: first.person.id, passkeyId: theirs.id }),
    ).toMatchObject({ ok: false, error: { code: 'PasskeyNotFound' } });
    expect(
      await removePasskey(deps, {
        userId: first.person.id,
        passkeyId: PasskeyId.generate(deps.ids),
      }),
    ).toMatchObject({ ok: false, error: { code: 'PasskeyNotFound' } });
  });
});

describe('spans', () => {
  it('records one span per use case, named after it', async () => {
    const { person, organization, started } = await aSignedUpPerson(1);
    const signedIn = expectOk(await aSignIn(1));
    await resolveSession(deps, signedIn.started.token, signal);
    await resolveMember(deps, { token: started.token, orgId: organization.orgId }, signal);
    await checkMember(deps, { token: started.token, orgId: organization.orgId }, signal);
    await describeMe(deps, started.session, signal);
    const begun = await beginAddPasskey(deps, person.id);
    expectOk(
      await completeAddPasskey(deps, {
        userId: person.id,
        challengeId: begun.challenge.id,
        registration: { credentialId: aCredentialId(2), valid: true },
      }),
    );
    const [first] = await listPasskeys(deps, person.id, signal);
    if (first === undefined) {
      throw new Error('Expected a passkey.');
    }
    expectOk(await removePasskey(deps, { userId: person.id, passkeyId: first.id }));
    await signOut(deps, started.token, signal);

    expect(tracer.spans.map((span) => span.name)).toEqual([
      'app.beginSignUp',
      'app.completeSignUp',
      'app.beginSignIn',
      'app.completeSignIn',
      'app.resolveSession',
      'app.resolveMember',
      'app.checkMember',
      'app.describeMe',
      'app.beginAddPasskey',
      'app.completeAddPasskey',
      'app.listPasskeys',
      'app.removePasskey',
      'app.signOut',
    ]);
    expect(tracer.spans.every((span) => !span.failed)).toBe(true);
  });

  it('records the code of a refused sign-in', async () => {
    await aSignedUpPerson(1);
    await aSignIn(1, { valid: false });

    expect(tracer.spans.at(-1)).toMatchObject({
      name: 'app.completeSignIn',
      attributes: { [errorCodeAttribute]: 'SignInFailed' },
      failed: false,
    });
  });

  it('fails the span of a use case that meets a bug', async () => {
    const { started } = await aSignedUpPerson(1);
    store.state.people.clear();

    await expect(describeMe(deps, started.session, signal)).rejects.toThrow('does not exist');
    expect(tracer.spans.at(-1)).toMatchObject({ name: 'app.describeMe', failed: true });
  });
});

describe('cancellation', () => {
  const reason = new Error('The request was cancelled.');

  /** Each use case that reads identity storage, run with `cancelled`. */
  const useCases: readonly [
    string,
    (cancelled: CancellationSignal, signedUp: SignedUp) => Promise<unknown>,
  ][] = [
    ['beginSignUp', (cancelled) => beginSignUp(deps, { displayName: 'Example Person' }, cancelled)],
    [
      'completeSignUp',
      (cancelled) =>
        completeSignUp(
          deps,
          {
            challengeId: ChallengeId.generate(deps.ids),
            registration: { credentialId: aCredentialId(9), valid: true },
            traceId: exampleTraceId,
          },
          cancelled,
        ),
    ],
    ['beginSignIn', (cancelled) => beginSignIn(deps, cancelled)],
    [
      'completeSignIn',
      (cancelled) =>
        completeSignIn(
          deps,
          {
            challengeId: ChallengeId.generate(deps.ids),
            assertion: { credentialId: aCredentialId(1), valid: true, signCount: 1 },
          },
          cancelled,
        ),
    ],
    ['resolveSession', (cancelled, { started }) => resolveSession(deps, started.token, cancelled)],
    [
      'resolveMember',
      (cancelled, { started, organization }) =>
        resolveMember(deps, { token: started.token, orgId: organization.orgId }, cancelled),
    ],
    ['describeMe', (cancelled, { started }) => describeMe(deps, started.session, cancelled)],
    ['listPasskeys', (cancelled, { person }) => listPasskeys(deps, person.id, cancelled)],
  ];

  it.each(useCases)('stops %s with the reason the caller cancelled', async (_name, run) => {
    const signedUp = await aSignedUpPerson(1);
    const cancellation = createManualCancellation();
    cancellation.cancel(reason);

    await expect(run(cancellation.signal, signedUp)).rejects.toBe(reason);
  });
});
