import { parseUuid, type Uuid } from './ids.ts';
import type { Clock, IdGenerator, Random } from './ports.ts';

const maxEpochMs = 2 ** 48 - 1;

function hex(value: number, digits: number): string {
  return value.toString(16).padStart(digits, '0');
}

/**
 * Builds a UUIDv7 (RFC 9562): 48 bits of Unix milliseconds, then the version, 12 random bits,
 * the variant and 62 random bits.
 */
export function uuidV7(epochMs: number, random: Random): Uuid {
  if (!Number.isInteger(epochMs) || epochMs < 0 || epochMs > maxEpochMs) {
    throw new RangeError(
      `A UUIDv7 needs an integer epoch time in [0, 2^48), got ${String(epochMs)}.`,
    );
  }
  const time = hex(epochMs, 12);
  const randA = random.nextUint32() & 0xfff;
  const variantAndRandB = 0x8000 | (random.nextUint32() & 0x3fff);
  const randC = random.nextUint32() >>> 0;
  const randD = random.nextUint32() & 0xffff;
  const uuid = parseUuid(
    `${time.slice(0, 8)}-${time.slice(8)}-7${hex(randA, 3)}-${hex(variantAndRandB, 4)}-${hex(randC, 8)}${hex(randD, 4)}`,
  );
  // Unreachable while the masks above hold; parsing keeps `Uuid` creatable only through its parser.
  if (!uuid.ok) {
    throw new Error('Built an invalid UUIDv7.');
  }
  return uuid.value;
}

/** An `IdGenerator` producing UUIDv7s from the given time and randomness sources. */
export function createIdGenerator(clock: Clock, random: Random): IdGenerator {
  return { next: () => uuidV7(clock.nowEpochMs(), random) };
}
