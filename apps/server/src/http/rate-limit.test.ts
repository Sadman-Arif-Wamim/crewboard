import { createManualClock } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRateLimiter, type RateLimiter } from './rate-limit.ts';

function aLimiter(maxClients = 100) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const limiter = createRateLimiter({ clock, limit: 3, windowMs: 60_000, maxClients });
  return { clock, limiter };
}

function allowed(limiter: RateLimiter, key: string): boolean {
  return limiter.take(key) === undefined;
}

function take(limiter: RateLimiter, key: string, times: number) {
  return Array.from({ length: times }, () => allowed(limiter, key));
}

describe('createRateLimiter', () => {
  it('allows the limit within the window, then refuses', () => {
    const { limiter } = aLimiter();
    expect(take(limiter, 'client-a', 4)).toEqual([true, true, true, false]);
  });

  it('counts each client apart', () => {
    const { limiter } = aLimiter();
    take(limiter, 'client-a', 3);
    expect(allowed(limiter, 'client-b')).toBe(true);
    expect(allowed(limiter, 'client-a')).toBe(false);
  });

  it('frees each attempt once the window has passed it, and counts no refusal', () => {
    const { clock, limiter } = aLimiter();
    limiter.take('client-a');
    clock.advanceMs(30_000);
    take(limiter, 'client-a', 2);
    expect(allowed(limiter, 'client-a')).toBe(false);
    clock.advanceMs(29_999);
    expect(allowed(limiter, 'client-a')).toBe(false);
    clock.advanceMs(1);
    expect(take(limiter, 'client-a', 2)).toEqual([true, false]);
    clock.advanceMs(30_000);
    expect(take(limiter, 'client-a', 3)).toEqual([true, true, false]);
  });

  it('forgets the client seen least recently once it remembers too many', () => {
    const { limiter } = aLimiter(2);
    take(limiter, 'client-a', 3);
    take(limiter, 'client-b', 3);
    take(limiter, 'client-a', 1);
    // Remembering client-c forgets client-b, which was seen before client-a's refused attempt.
    limiter.take('client-c');
    expect(allowed(limiter, 'client-a')).toBe(false);
    expect(allowed(limiter, 'client-b')).toBe(true);
  });

  it('says how many seconds remain until the oldest attempt leaves the window', () => {
    const { clock, limiter } = aLimiter();
    take(limiter, 'client-a', 3);
    expect(limiter.take('client-a')).toBe(60);
    clock.advanceMs(59_500);
    expect(limiter.take('client-a')).toBe(1);
  });
});
