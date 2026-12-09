// In-memory storage for the identity use cases, for tests of this package and of the server. It
// keeps the guarantees of the Postgres one that the use cases rely on: challenges are taken once,
// credential IDs are unique, revoked sessions are never found, and removing a passkey revokes
// the sessions it signed in. Also a tracer that records the spans use cases start.
import type {
  Challenge,
  MembershipRole,
  OrganizationName,
  Passkey,
  Session,
  SignUpDecision,
  StartedSession,
} from '@crewboard/domain';
import {
  err,
  ok,
  type ChallengeId,
  type OrgId,
  type SessionId,
  type UserId,
} from '@crewboard/kernel';
import { passkeyAlreadyRegistered } from './identity/errors.ts';
import type { IdentityStore, Person, SignedInStore } from './identity/ports.ts';
import type { Tracer } from './tracing.ts';

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface StoredSession {
  readonly session: Session;
  readonly revokedAtEpochMs: number | null;
}

/** Everything the in-memory store holds, for tests to inspect. */
export interface IdentityState {
  readonly people: Map<UserId, Person>;
  readonly organizations: Map<OrgId, OrganizationName>;
  readonly memberships: Map<string, MembershipRole>;
  /** By credential ID, in hex. */
  readonly passkeys: Map<string, Passkey>;
  /** By token, in hex. */
  readonly sessions: Map<string, StoredSession>;
  readonly challenges: Map<ChallengeId, Challenge>;
  /** Event types recorded per organization, in order. */
  readonly events: Map<OrgId, string[]>;
}

export interface InMemoryIdentityStore extends IdentityStore, SignedInStore {
  readonly state: IdentityState;
  /** Adds an organization with `userId` as a member, as another sign-up or an invitation would. */
  addMembership(orgId: OrgId, name: OrganizationName, userId: UserId, role: MembershipRole): void;
}

function membershipKey(orgId: OrgId, userId: UserId): string {
  return `${orgId}/${userId}`;
}

/** Creates an empty in-memory identity store. */
export function createInMemoryIdentityStore(): InMemoryIdentityStore {
  const state: IdentityState = {
    people: new Map(),
    organizations: new Map(),
    memberships: new Map(),
    passkeys: new Map(),
    sessions: new Map(),
    challenges: new Map(),
    events: new Map(),
  };

  const startSessionIn = (started: StartedSession): void => {
    state.sessions.set(hexOf(started.token), { session: started.session, revokedAtEpochMs: null });
  };

  const passkeysOf = (userId: UserId): readonly Passkey[] =>
    [...state.passkeys.values()]
      .filter((passkey) => passkey.userId === userId)
      .sort((left, right) => left.createdAtEpochMs - right.createdAtEpochMs);

  const updateSession = (
    sessionId: SessionId,
    change: (stored: StoredSession) => StoredSession,
  ) => {
    for (const [token, stored] of state.sessions) {
      if (stored.session.id === sessionId) {
        state.sessions.set(token, change(stored));
      }
    }
  };

  return {
    state,
    addMembership: (orgId, name, userId, role) => {
      state.organizations.set(orgId, name);
      state.memberships.set(membershipKey(orgId, userId), role);
    },
    saveChallenge: (challenge) => {
      state.challenges.set(challenge.id, challenge);
      return Promise.resolve();
    },
    takeChallenge: (id) => {
      const challenge = state.challenges.get(id);
      state.challenges.delete(id);
      return Promise.resolve(challenge);
    },
    signUp: (decision: SignUpDecision, started) => {
      const credential = hexOf(decision.passkey.credentialId);
      if (state.passkeys.has(credential)) {
        return Promise.resolve(err(passkeyAlreadyRegistered));
      }
      state.people.set(decision.user.id, {
        id: decision.user.id,
        displayName: decision.user.displayName,
      });
      state.organizations.set(decision.organization.id, decision.organization.name);
      state.memberships.set(
        membershipKey(decision.membership.orgId, decision.membership.userId),
        decision.membership.role,
      );
      state.passkeys.set(credential, decision.passkey);
      state.events.set(
        decision.organization.id,
        decision.events.map((event) => event.type),
      );
      startSessionIn(started);
      return Promise.resolve(ok(undefined));
    },
    findPasskey: (credentialId) => Promise.resolve(state.passkeys.get(hexOf(credentialId))),
    recordSignIn: ({ passkey, signCount, started }) => {
      state.passkeys.set(hexOf(passkey.credentialId), {
        ...passkey,
        signCount,
        lastUsedAtEpochMs: started.session.createdAtEpochMs,
      });
      startSessionIn(started);
      return Promise.resolve();
    },
    findSession: (token) => {
      const stored = state.sessions.get(hexOf(token));
      return Promise.resolve(
        stored === undefined || stored.revokedAtEpochMs !== null ? undefined : stored.session,
      );
    },
    recordActivity: (sessionId, atEpochMs) => {
      updateSession(sessionId, (stored) => ({
        ...stored,
        session: { ...stored.session, lastSeenAtEpochMs: atEpochMs },
      }));
      return Promise.resolve();
    },
    roleOf: (orgId, userId) => Promise.resolve(state.memberships.get(membershipKey(orgId, userId))),
    findPerson: (userId) => Promise.resolve(state.people.get(userId)),
    organizationsOf: (userId) =>
      Promise.resolve(
        [...state.memberships].flatMap(([key, role]) => {
          const [orgId, member] = key.split('/');
          const entry = [...state.organizations].find(([id]) => id === orgId);
          return member === userId && entry !== undefined
            ? [{ orgId: entry[0], name: entry[1], role }]
            : [];
        }),
      ),
    passkeysOf: (userId) => Promise.resolve(passkeysOf(userId)),
    lockPasskeysOf: (userId) => Promise.resolve(passkeysOf(userId)),
    addPasskey: (passkey) => {
      const credential = hexOf(passkey.credentialId);
      if (state.passkeys.has(credential)) {
        return Promise.resolve(err(passkeyAlreadyRegistered));
      }
      state.passkeys.set(credential, passkey);
      return Promise.resolve(ok(undefined));
    },
    removePasskey: (passkey, atEpochMs) => {
      state.passkeys.delete(hexOf(passkey.credentialId));
      for (const [token, stored] of state.sessions) {
        if (stored.session.passkeyId === passkey.id && stored.revokedAtEpochMs === null) {
          state.sessions.set(token, { ...stored, revokedAtEpochMs: atEpochMs });
        }
      }
      return Promise.resolve();
    },
    revokeSession: (token, atEpochMs) => {
      const stored = state.sessions.get(hexOf(token));
      if (stored !== undefined && stored.revokedAtEpochMs === null) {
        state.sessions.set(hexOf(token), { ...stored, revokedAtEpochMs: atEpochMs });
      }
      return Promise.resolve();
    },
  };
}

/** A span the recording tracer kept. */
export interface RecordedSpan {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  /** The exception that failed the span, if one did. */
  readonly exception: unknown;
  readonly failed: boolean;
}

export interface RecordingTracer extends Tracer {
  /** The spans that have ended, in the order they ended. */
  readonly spans: readonly RecordedSpan[];
}

/** A tracer that keeps every span in memory, for tests that check what a use case recorded. */
export function createRecordingTracer(): RecordingTracer {
  const spans: RecordedSpan[] = [];
  return {
    spans,
    inActiveSpan: async (name, work) => {
      const attributes: Record<string, string> = {};
      let exception: unknown;
      let failed = false;
      try {
        return await work({
          setAttribute: (key, value) => {
            attributes[key] = value;
          },
          recordException: (error) => {
            exception = error;
            failed = true;
          },
        });
      } finally {
        spans.push({ name, attributes, exception, failed });
      }
    },
  };
}
