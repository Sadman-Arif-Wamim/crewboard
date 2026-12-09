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

/**
 * Tells the core that its caller no longer wants a result, for example because a request timed
 * out or its client disconnected. Adapters stop their I/O when it aborts. A runtime `AbortSignal`
 * fits this interface, so callers pass one unchanged; the core never needs runtime globals.
 */
export interface CancellationSignal {
  readonly aborted: boolean;
  /** Why the signal aborted; `undefined` until then. */
  readonly reason: unknown;
  /** Throws `reason` if the signal has aborted. */
  throwIfAborted(): void;
  addEventListener(
    type: 'abort',
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}
