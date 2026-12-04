import type { Clock, IdGenerator, Random } from './ports.ts';
import { createIdGenerator } from './uuid-v7.ts';

/** A clock that moves only when told to. */
export interface ManualClock extends Clock {
  /** Moves time forward; time never runs backwards on its own. */
  advanceMs(durationMs: number): void;
  /** Jumps to an exact time, for example to simulate a skewed or reset clock. */
  setEpochMs(epochMs: number): void;
}

function assertEpochMs(epochMs: number): void {
  if (!Number.isInteger(epochMs) || epochMs < 0) {
    throw new RangeError(`Expected a non-negative integer epoch time, got ${String(epochMs)}.`);
  }
}

/** Creates a clock that starts at `startEpochMs` and moves only when advanced or set. */
export function createManualClock(options: { readonly startEpochMs: number }): ManualClock {
  assertEpochMs(options.startEpochMs);
  let nowEpochMs = options.startEpochMs;
  return {
    nowEpochMs: () => nowEpochMs,
    advanceMs: (durationMs) => {
      if (!Number.isInteger(durationMs) || durationMs < 0) {
        throw new RangeError(
          `Expected a non-negative integer duration, got ${String(durationMs)}.`,
        );
      }
      nowEpochMs += durationMs;
    },
    setEpochMs: (epochMs) => {
      assertEpochMs(epochMs);
      nowEpochMs = epochMs;
    },
  };
}

function rotateLeft(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

/** splitmix32: spreads one 32-bit seed over the four words of xoshiro's state. */
function splitmix32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x9e3779b9) | 0;
    let mixed = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
    mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97);
    return (mixed ^ (mixed >>> 15)) >>> 0;
  };
}

/**
 * Creates xoshiro128** randomness from a 32-bit seed. The sequence for a seed is part of the
 * replay contract (`SIM_SEED`), so it must never change.
 */
export function createSeededRandom(seed: number): Random {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError(`Expected an unsigned 32-bit integer seed, got ${String(seed)}.`);
  }
  const nextSeedWord = splitmix32(seed);
  let s0 = nextSeedWord();
  let s1 = nextSeedWord();
  let s2 = nextSeedWord();
  let s3 = nextSeedWord();
  return {
    nextUint32: () => {
      const result = Math.imul(rotateLeft(Math.imul(s1, 5), 7), 9) >>> 0;
      const shifted = s1 << 9;
      s2 ^= s0;
      s3 ^= s1;
      s1 ^= s2;
      s0 ^= s3;
      s2 ^= shifted;
      s3 = rotateLeft(s3, 11);
      return result;
    },
  };
}

/** UUIDv7s that depend only on the given clock and randomness, so a seed replays them exactly. */
export function createSeededIdGenerator(clock: Clock, random: Random): IdGenerator {
  return createIdGenerator(clock, random);
}
