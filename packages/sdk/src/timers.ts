/**
 * Time as the client sees it. Retries and timeouts go through this, so tests pass a fake one and
 * never really wait.
 */
export interface Timers {
  /** Milliseconds since the Unix epoch. Also used to read a `Retry-After` date. */
  nowEpochMs(): number;
  /** Resolves after `durationMs`, or rejects as soon as `signal` aborts. */
  sleep(durationMs: number, signal: AbortSignal): Promise<void>;
  /** A signal that aborts with a `TimeoutError` after `durationMs`. */
  timeout(durationMs: number): AbortSignal;
}

/** Why `signal` aborted, as an `Error`, so it can be thrown or used to reject a promise. */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

/** The real timers, using only what browsers and Node.js both provide. */
export const systemTimers: Timers = {
  nowEpochMs: () => Date.now(),
  sleep: (durationMs, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortReason(signal));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, durationMs);
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  timeout: (durationMs) => AbortSignal.timeout(durationMs),
};
