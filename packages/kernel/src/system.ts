import type { Clock, IdGenerator, Random } from './ports.ts';
import { createIdGenerator } from './uuid-v7.ts';

export {
  runShutdown,
  type ShutdownLog,
  type ShutdownOptions,
  type ShutdownResult,
  type ShutdownStep,
} from './shutdown.ts';

// Kernel compiles without DOM or Node types so it stays runtime-neutral; Web Crypto is a global
// in Node and in browsers, and this is the one part of it the kernel uses.
declare const crypto: {
  getRandomValues<T extends Uint32Array>(array: T): T;
};

/** The real clock. Only composition roots use it; the core receives a `Clock`. */
export const systemClock: Clock = {
  nowEpochMs: () => Date.now(),
};

/** Cryptographically strong randomness. Only composition roots use it; the core receives a `Random`. */
export const systemRandom: Random = {
  nextUint32: () => crypto.getRandomValues(new Uint32Array(1)).at(0) ?? 0,
};

/** UUIDv7s from the real clock and strong randomness. */
export const systemIdGenerator: IdGenerator = createIdGenerator(systemClock, systemRandom);
