import {
  SessionId,
  type Clock,
  type IdGenerator,
  type PasskeyId,
  type Random,
  type UserId,
} from '@crewboard/kernel';
import { randomBytes } from './random-bytes.ts';

/** A session ends this long after sign-in, however active it is. */
export const sessionLifetimeMs = 7 * 24 * 60 * 60_000;

/** A session unused for this long ends. */
export const sessionIdleTimeoutMs = 24 * 60 * 60_000;

/** Activity is recorded at most this often, so not every request writes to the database. */
export const sessionActivityIntervalMs = 60_000;

/** Bytes of randomness in a session token. */
export const sessionTokenLength = 32;

/** A person signed in with one of their passkeys. Revoked sessions are never loaded. */
export interface Session {
  readonly id: SessionId;
  readonly userId: UserId;
  /** The passkey that signed in; removing it ends the session. */
  readonly passkeyId: PasskeyId;
  readonly createdAtEpochMs: number;
  readonly lastSeenAtEpochMs: number;
  readonly expiresAtEpochMs: number;
}

/** A new session and its token. Only a hash of the token is ever stored. */
export interface StartedSession {
  readonly session: Session;
  readonly token: Uint8Array;
}

export interface SessionDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
}

/** Starts a new session. Every sign-in gets its own: a session is never reused. */
export function startSession(
  deps: SessionDeps,
  input: { readonly userId: UserId; readonly passkeyId: PasskeyId },
): StartedSession {
  const now = deps.clock.nowEpochMs();
  return {
    session: {
      id: SessionId.generate(deps.ids),
      userId: input.userId,
      passkeyId: input.passkeyId,
      createdAtEpochMs: now,
      lastSeenAtEpochMs: now,
      expiresAtEpochMs: now + sessionLifetimeMs,
    },
    token: randomBytes(deps.random, sessionTokenLength),
  };
}

/** Whether a session still signs its person in. */
export type SessionVerdict =
  /** `recordActivity` says whether to store that the session was used now. */
  | { readonly kind: 'active'; readonly session: Session; readonly recordActivity: boolean }
  | { readonly kind: 'expired' }
  | { readonly kind: 'idle' };

/** Checks a session at `nowEpochMs` against its lifetime and its idle timeout. */
export function checkSession(session: Session, nowEpochMs: number): SessionVerdict {
  if (nowEpochMs >= session.expiresAtEpochMs) {
    return { kind: 'expired' };
  }
  const idleMs = nowEpochMs - session.lastSeenAtEpochMs;
  if (idleMs >= sessionIdleTimeoutMs) {
    return { kind: 'idle' };
  }
  return { kind: 'active', session, recordActivity: idleMs >= sessionActivityIntervalMs };
}
