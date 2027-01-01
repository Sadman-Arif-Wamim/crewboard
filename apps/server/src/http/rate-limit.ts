import type { Clock } from '@crewboard/kernel';

/** Each client may ask to pair a runner this often (ADR 0026). */
export const pairingRequestLimit = { limit: 10, windowMs: 10 * 60_000, maxClients: 10_000 };

/** Sign-up and sign-in requests share one allowance per client address (ADR 0041). */
export const ceremonyLimit = { limit: 30, windowMs: 10 * 60_000, maxClients: 10_000 };

/** Opening invite links and joining with them share one allowance per client address (ADR 0060). */
export const inviteLimit = { limit: 30, windowMs: 10 * 60_000, maxClients: 10_000 };

/** What one session may ask of the API (ADR 0041). */
export const sessionRequestLimit = { limit: 600, windowMs: 60_000, maxClients: 10_000 };

/** Allows a client a number of attempts in a sliding window of time. */
export interface RateLimiter {
  /**
   * Counts an attempt by `clientKey` and answers undefined. When it has used its allowance, counts
   * nothing and answers how many seconds until it may try again.
   */
  take(clientKey: string): number | undefined;
}

/** For building a server whose requests are not to be counted. */
export const unlimited: RateLimiter = { take: () => undefined };

/** Thrown for a request over its limit; the error handler answers 429 with Retry-After. */
export class RateLimited extends Error {
  override readonly name = 'RateLimited';
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Too many requests. Retry later.');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Counts a request against `key`, and throws `RateLimited` once it is over the limit. */
export function takeOrThrow(limiter: RateLimiter, key: string): void {
  const retryAfterSeconds = limiter.take(key);
  if (retryAfterSeconds !== undefined) {
    throw new RateLimited(retryAfterSeconds);
  }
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
    take: (clientKey) => {
      const now = options.clock.nowEpochMs();
      const recent = (attempts.get(clientKey) ?? []).filter(
        (atEpochMs) => now - atEpochMs < options.windowMs,
      );
      // Re-inserting moves the client to the end, so the first key is the least recent.
      attempts.delete(clientKey);
      if (recent.length >= options.limit) {
        attempts.set(clientKey, recent);
        const [oldest = now] = recent;
        return Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1_000));
      }
      attempts.set(clientKey, [...recent, now]);
      if (attempts.size > options.maxClients) {
        const [leastRecent] = attempts.keys();
        if (leastRecent !== undefined) {
          attempts.delete(leastRecent);
        }
      }
      return undefined;
    },
  };
}
