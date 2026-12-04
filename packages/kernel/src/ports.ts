import type { Uuid } from './ids.ts';

/** The only source of the current time for the core (architecture rule 9). */
export interface Clock {
  /** Milliseconds since the Unix epoch, as an integer. */
  nowEpochMs(): number;
}

/** The only source of randomness for the core (architecture rule 9). */
export interface Random {
  /** A uniformly distributed integer in [0, 2^32). */
  nextUint32(): number;
}

/** The only source of new identifiers for the core (architecture rule 9). */
export interface IdGenerator {
  /** A new UUIDv7. */
  next(): Uuid;
}
