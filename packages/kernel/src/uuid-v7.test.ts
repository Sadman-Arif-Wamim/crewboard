import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseUuid } from './ids.ts';
import type { Random } from './ports.ts';
import { createManualClock, createSeededRandom } from './testing.ts';
import { createIdGenerator, uuidV7 } from './uuid-v7.ts';

function aRandomReturning(...values: readonly number[]): Random {
  let index = 0;
  return {
    nextUint32: () => {
      const value = values[index % values.length] ?? 0;
      index += 1;
      return value;
    },
  };
}

describe('uuidV7', () => {
  it('lays out the time, version, variant and random bits', () => {
    expect(uuidV7(0x0123_4567_89ab, aRandomReturning(0xffff_ffff))).toBe(
      '01234567-89ab-7fff-bfff-ffffffffffff',
    );
    expect(uuidV7(0, aRandomReturning(0))).toBe('00000000-0000-7000-8000-000000000000');
  });

  it('takes each random field from the right bits of successive values', () => {
    expect(uuidV7(1, aRandomReturning(0x1234_5abc, 0xdead_4567, 0x89ab_cdef, 0xffff_0123))).toBe(
      '00000000-0001-7abc-8567-89abcdef0123',
    );
  });

  it('always produces a valid UUIDv7 that sorts by time', () => {
    fc.assert(
      fc.property(fc.nat({ max: 2 ** 48 - 2 }), fc.nat({ max: 0xffffffff }), (epochMs, seed) => {
        const random = createSeededRandom(seed);
        const earlier = uuidV7(epochMs, random);
        const later = uuidV7(epochMs + 1, random);
        expect(parseUuid(earlier).ok).toBe(true);
        expect(earlier < later).toBe(true);
      }),
    );
  });

  it.each([-1, 2 ** 48, 1.5, Number.NaN])('rejects an epoch time of %s', (epochMs) => {
    expect(() => uuidV7(epochMs, aRandomReturning(0))).toThrow(
      `A UUIDv7 needs an integer epoch time in [0, 2^48), got ${String(epochMs)}.`,
    );
  });

  it('accepts the largest epoch time', () => {
    expect(uuidV7(2 ** 48 - 1, aRandomReturning(0))).toBe('ffffffff-ffff-7000-8000-000000000000');
  });
});

describe('createIdGenerator', () => {
  it('reads the clock for every identifier', () => {
    const clock = createManualClock({ startEpochMs: 0 });
    const ids = createIdGenerator(clock, aRandomReturning(0));
    const first = ids.next();
    clock.advanceMs(1);
    expect([first, ids.next()]).toEqual([
      '00000000-0000-7000-8000-000000000000',
      '00000000-0001-7000-8000-000000000000',
    ]);
  });
});
