import type { Clock } from '@crewboard/kernel';

/** Each client may ask to pair a runner this often (ADR 0026). */
export const pairingRequestLimit = { limit: 10, windowMs: 10 * 60_000, maxClients: 10_000 };

/** Allows a client a number of attempts in a sliding window of time. */
export interface RateLimiter {
  /** Counts an attempt by `clientKey`; false, counting nothing, when it has used its allowance. */
  tryTake(clientKey: string): boolean;
}

/**
 * A rate limiter that remembers, for each client, when its recent attempts were. It lives in this
 * process's memory (ADR 0026): each server process counts on its own, and a restart forgets. At
 * most `maxClients` are remembered; past that, the client seen least recently is forgotten, so
 * memory stays bounded however many addresses send requests.
 */
export function createRateLimiter(options: {
  readonly clock: Clock;
  readonly limit: number;
  readonly windowMs: number;
  readonly maxClients: number;
}): RateLimiter {
  const attempts = new Map<string, readonly number[]>();
  return {
    tryTake: (clientKey) => {
      const now = options.clock.nowEpochMs();
      const recent = (attempts.get(clientKey) ?? []).filter(
        (atEpochMs) => now - atEpochMs < options.windowMs,
      );
      // Re-inserting moves the client to the end, so the first key is the least recent.
      attempts.delete(clientKey);
      if (recent.length >= options.limit) {
        attempts.set(clientKey, recent);
        return false;
      }
      attempts.set(clientKey, [...recent, now]);
      if (attempts.size > options.maxClients) {
        const [leastRecent] = attempts.keys();
        if (leastRecent !== undefined) {
          attempts.delete(leastRecent);
        }
      }
      return true;
    },
  };
}
