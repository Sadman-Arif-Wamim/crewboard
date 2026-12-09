import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Random } from './ports.ts';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from './testing.ts';

const startEpochMs = 1_733_300_000_000;

function take(random: Random, count: number): readonly number[] {
  return Array.from({ length: count }, () => random.nextUint32());
}

describe('createManualClock', () => {
  it('starts at the given time and stays there', () => {
    const clock = createManualClock({ startEpochMs });
    expect([clock.nowEpochMs(), clock.nowEpochMs()]).toEqual([startEpochMs, startEpochMs]);
  });

  it('moves forward only when advanced', () => {
    const clock = createManualClock({ startEpochMs });
    clock.advanceMs(250);
    clock.advanceMs(0);
    expect(clock.nowEpochMs()).toBe(startEpochMs + 250);
  });

  it('jumps to an exact time, including backwards', () => {
    const clock = createManualClock({ startEpochMs });
    clock.setEpochMs(0);
    expect(clock.nowEpochMs()).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN])('rejects a start time of %s', (epochMs) => {
    expect(() => createManualClock({ startEpochMs: epochMs })).toThrow(
      `Expected a non-negative integer epoch time, got ${String(epochMs)}.`,
    );
  });

  it.each([-1, 0.5, Number.POSITIVE_INFINITY])('rejects advancing by %s', (durationMs) => {
    const clock = createManualClock({ startEpochMs });
    expect(() => {
      clock.advanceMs(durationMs);
    }).toThrow(`Expected a non-negative integer duration, got ${String(durationMs)}.`);
    expect(clock.nowEpochMs()).toBe(startEpochMs);
  });

  it('rejects setting an invalid time and keeps the current one', () => {
    const clock = createManualClock({ startEpochMs });
    expect(() => {
      clock.setEpochMs(-5);
    }).toThrow(RangeError);
    expect(clock.nowEpochMs()).toBe(startEpochMs);
  });
});

describe('createSeededRandom', () => {
  it('produces the recorded sequence for a seed, which replays depend on', () => {
    expect(take(createSeededRandom(42), 5)).toEqual([
      660444221, 3652823732, 77672526, 910233633, 2297337756,
    ]);
    expect(take(createSeededRandom(0), 3)).toEqual([1789933344, 44971166, 2521387044]);
  });

  it('replays the same sequence for the same seed', () => {
    fc.assert(
      fc.property(fc.nat({ max: 0xffffffff }), (seed) => {
        expect(take(createSeededRandom(seed), 20)).toEqual(take(createSeededRandom(seed), 20));
      }),
    );
  });

  it('produces different sequences for different seeds', () => {
    fc.assert(
      fc.property(fc.nat({ max: 0xffffffff }), fc.nat({ max: 0xffffffff }), (a, b) => {
        fc.pre(a !== b);
        expect(take(createSeededRandom(a), 4)).not.toEqual(take(createSeededRandom(b), 4));
      }),
    );
  });

  it('stays within the unsigned 32-bit range', () => {
    fc.assert(
      fc.property(fc.nat({ max: 0xffffffff }), (seed) => {
        for (const value of take(createSeededRandom(seed), 50)) {
          expect(Number.isInteger(value) && value >= 0 && value <= 0xffffffff).toBe(true);
        }
      }),
    );
  });

  it.each([-1, 0x1_0000_0000, 2.5])('rejects a seed of %s', (seed) => {
    expect(() => createSeededRandom(seed)).toThrow(
      `Expected an unsigned 32-bit integer seed, got ${String(seed)}.`,
    );
  });

  it('accepts the largest seed', () => {
    expect(take(createSeededRandom(0xffffffff), 1)).toHaveLength(1);
  });
});

describe('createSeededIdGenerator', () => {
  it('replays the recorded identifiers for a seed and clock', () => {
    const ids = createSeededIdGenerator(createManualClock({ startEpochMs }), createSeededRandom(7));
    expect([ids.next(), ids.next()]).toEqual([
      '019390bb-1500-748b-8b5c-ee0adc20d522',
      '019390bb-1500-7ba7-ba42-4e7cb912b14e',
    ]);
  });
});

describe('createManualCancellation', () => {
  it('starts unaborted, and throws nothing', () => {
    const { signal } = createManualCancellation();

    expect(signal.aborted).toBe(false);
    expect(signal.reason).toBeUndefined();
    expect(() => {
      signal.throwIfAborted();
    }).not.toThrow();
  });

  it('aborts once with its reason, calling each listener once and then dropping them', () => {
    const cancellation = createManualCancellation();
    const reason = new Error('Cancelled.');
    const calls: string[] = [];
    cancellation.signal.addEventListener('abort', () => calls.push('first'));
    cancellation.signal.addEventListener('abort', () => calls.push('second'));

    cancellation.cancel(reason);
    cancellation.cancel(new Error('Ignored.'));

    expect(calls).toEqual(['first', 'second']);
    expect(cancellation.signal.aborted).toBe(true);
    expect(cancellation.signal.reason).toBe(reason);
    expect(cancellation.listenerCount()).toBe(0);
    expect(() => {
      cancellation.signal.throwIfAborted();
    }).toThrow(reason);
  });

  it('forgets a removed listener', () => {
    const cancellation = createManualCancellation();
    const calls: string[] = [];
    const listener = () => calls.push('called');
    cancellation.signal.addEventListener('abort', listener);
    expect(cancellation.listenerCount()).toBe(1);

    cancellation.signal.removeEventListener('abort', listener);
    cancellation.cancel(new Error('Cancelled.'));

    expect(cancellation.listenerCount()).toBe(0);
    expect(calls).toEqual([]);
  });
});
