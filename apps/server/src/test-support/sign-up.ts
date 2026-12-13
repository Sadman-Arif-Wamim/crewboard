// Signs example people up against real Postgres, for the server's integration tests.
import type { IdentityStore } from '@crewboard/app';
import { decideSignUp, parseDisplayName, startSession } from '@crewboard/domain';
import { UserId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const counter = { credentials: 1 };

/**
 * Signs a new person up, which creates their organization and its first two events, and returns
 * their session cookie's value.
 */
export async function aSignedUpPerson(identityStore: IdentityStore) {
  counter.credentials += 1;
  const displayName = parseDisplayName('Example Person');
  if (!displayName.ok) {
    throw new Error(displayName.error.message);
  }
  const deps = { clock: systemClock, ids: systemIdGenerator, random: systemRandom };
  const decision = decideSignUp(deps, {
    ceremony: {
      kind: 'sign-up',
      userId: UserId.generate(systemIdGenerator),
      displayName: displayName.value,
    },
    organizationName: undefined,
    credential: {
      credentialId: crypto.getRandomValues(new Uint8Array(16)),
      publicKey: new Uint8Array(77).fill(counter.credentials % 256),
      signCount: 0,
      transports: ['internal'],
    },
  });
  const started = startSession(deps, { userId: decision.user.id, passkeyId: decision.passkey.id });
  const stored = await identityStore.signUp(
    decision,
    started,
    traceId,
    AbortSignal.timeout(10_000),
  );
  if (!stored.ok) {
    throw new Error(stored.error.message);
  }
  return {
    orgId: decision.organization.id,
    userId: decision.user.id,
    cookie: Buffer.from(started.token).toString('base64url'),
  };
}
