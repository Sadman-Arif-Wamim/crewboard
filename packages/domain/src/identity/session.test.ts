import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { PasskeyId, SessionId } from '@crewboard/kernel';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkSession,
  sessionActivityIntervalMs,
  sessionIdleTimeoutMs,
  sessionLifetimeMs,
  sessionTokenLength,
  startSession,
} from './session.ts';
import { aUserId } from './test-support.ts';

function someDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(1);
  return { clock, ids: createSeededIdGenerator(clock, random), random };
}

function aStartedSession() {
  const deps = someDeps();
  const userId = aUserId(deps);
  const passkeyId = PasskeyId.generate(deps.ids);
  return { deps, userId, passkeyId, started: startSession(deps, { userId, passkeyId }) };
}

describe('startSession', () => {
  it('starts a session that lasts seven days, with a 32-byte token', () => {
    const { deps, userId, passkeyId, started } = aStartedSession();
    const now = deps.clock.nowEpochMs();
    expect(started.session).toEqual({
      id: expect.any(String) as unknown,
      userId,
      passkeyId,
      createdAtEpochMs: now,
      lastSeenAtEpochMs: now,
      expiresAtEpochMs: now + 7 * 24 * 60 * 60_000,
    });
    expect(SessionId.parse(started.session.id).ok).toBe(true);
    expect(started.token).toHaveLength(sessionTokenLength);
  });

  it('starts a new session with a new token on every sign-in', () => {
    const { deps, userId, passkeyId, started } = aStartedSession();
    const again = startSession(deps, { userId, passkeyId });
    expect(again.session.id).not.toBe(started.session.id);
    expect(again.token).not.toEqual(started.token);
  });
});

describe('checkSession', () => {
  const { started } = aStartedSession();
  const { session } = started;
  const start = session.createdAtEpochMs;

  it('keeps a fresh session active without recording activity', () => {
    expect(checkSession(session, start)).toEqual({
      kind: 'active',
      session,
      recordActivity: false,
    });
  });

  it('records activity once a minute at most', () => {
    expect(checkSession(session, start + sessionActivityIntervalMs - 1)).toMatchObject({
      recordActivity: false,
    });
    expect(checkSession(session, start + sessionActivityIntervalMs)).toMatchObject({
      kind: 'active',
      recordActivity: true,
    });
  });

  it('ends a session unused for 24 hours', () => {
    expect(sessionIdleTimeoutMs).toBe(24 * 60 * 60_000);
    expect(checkSession(session, start + sessionIdleTimeoutMs - 1).kind).toBe('active');
    expect(checkSession(session, start + sessionIdleTimeoutMs)).toEqual({ kind: 'idle' });
  });

  it('ends a session seven days after sign-in, however active it is', () => {
    const active = { ...session, lastSeenAtEpochMs: session.expiresAtEpochMs - 1 };
    expect(checkSession(active, session.expiresAtEpochMs - 1).kind).toBe('active');
    expect(checkSession(active, session.expiresAtEpochMs)).toEqual({ kind: 'expired' });
  });

  it('is active exactly while within both the lifetime and the idle timeout', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: sessionLifetimeMs + 1 }),
        fc.integer({ min: 0, max: 2 * sessionIdleTimeoutMs }),
        (lastSeenOffsetMs, idleMs) => {
          const lastSeen = start + Math.min(lastSeenOffsetMs, sessionLifetimeMs);
          const now = lastSeen + idleMs;
          const verdict = checkSession({ ...session, lastSeenAtEpochMs: lastSeen }, now);
          const shouldBeActive = now < session.expiresAtEpochMs && idleMs < sessionIdleTimeoutMs;
          expect(verdict.kind === 'active').toBe(shouldBeActive);
        },
      ),
    );
  });
});
