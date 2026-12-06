import { abortReason, type Timers } from './timers.ts';

/** Sends one request. Matches the `fetch` that openapi-fetch calls, so tests can record calls. */
export type Fetch = (request: Request) => Promise<Response>;

/**
 * Supplies the headers that authenticate one attempt, such as `Authorization`. It runs before
 * every attempt, retries included, so a token that expired in between can be replaced.
 */
export type Authorize = (attempt: {
  readonly method: string;
  readonly url: string;
  readonly signal: AbortSignal;
}) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;

export interface RetryPolicy {
  /** Attempts in all, the first included. */
  readonly maxAttempts: number;
  /** The backoff ceiling before the first retry; it doubles for each retry after that. */
  readonly baseDelayMs: number;
  /** The highest backoff ceiling. */
  readonly maxDelayMs: number;
}

export interface RetryingFetchOptions {
  readonly fetch: Fetch;
  readonly timers: Timers;
  /** A number in [0, 1), for jitter. */
  readonly random: () => number;
  readonly policy: RetryPolicy;
  /** Bounds the whole call: every attempt and every wait between them. */
  readonly timeoutMs: number;
  readonly authorize: Authorize | undefined;
}

const problemContentType = 'application/problem+json';

/** Full jitter: anywhere from zero up to the exponential ceiling for this retry. */
export function backoffDelayMs(retry: number, policy: RetryPolicy, random: () => number): number {
  const ceilingMs = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));
  return Math.floor(random() * ceilingMs);
}

/** A `Retry-After` header as a delay: either whole seconds or an HTTP date (RFC 9110). */
export function retryAfterDelayMs(header: string | null, nowEpochMs: number): number | undefined {
  if (header === null) {
    return undefined;
  }
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    return Number(value) * 1_000;
  }
  const dateEpochMs = Date.parse(value);
  return Number.isNaN(dateEpochMs) ? undefined : Math.max(0, dateEpochMs - nowEpochMs);
}

/**
 * Whether a response is worth sending again unchanged: rate limited, temporarily unavailable, or
 * refused because the same `Idempotency-Key` is still being processed. No other 4xx is.
 */
export async function isRetryableResponse(response: Response): Promise<boolean> {
  if (response.status === 429 || response.status === 503) {
    return true;
  }
  if (response.status !== 409) {
    return false;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.startsWith(problemContentType)) {
    return false;
  }
  try {
    const problem: unknown = await response.clone().json();
    return (
      typeof problem === 'object' &&
      problem !== null &&
      'code' in problem &&
      problem.code === 'IdempotencyKeyInFlight'
    );
  } catch {
    return false;
  }
}

/** A request that never reached the server: the connection failed, so it is safe to resend. */
function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

type Attempt =
  | { readonly kind: 'response'; readonly response: Response }
  | { readonly kind: 'network-error'; readonly error: unknown };

/** Ends the call with what the last attempt produced. */
function settle(attempt: Attempt): Response {
  if (attempt.kind === 'response') {
    return attempt.response;
  }
  throw attempt.error;
}

/**
 * Wraps `fetch` with authentication, an overall timeout and retries. Each attempt sends a copy of
 * the same request, so a write keeps its `Idempotency-Key` across retries.
 */
export function createRetryingFetch(options: RetryingFetchOptions): Fetch {
  const { timers, policy } = options;

  async function prepare(request: Request, signal: AbortSignal): Promise<Request> {
    const attempt = new Request(request.clone(), { signal });
    if (options.authorize !== undefined) {
      const headers = await options.authorize({
        method: attempt.method,
        url: attempt.url,
        signal,
      });
      for (const [name, value] of Object.entries(headers)) {
        attempt.headers.set(name, value);
      }
    }
    return attempt;
  }

  async function send(request: Request, signal: AbortSignal): Promise<Attempt> {
    const attemptRequest = await prepare(request, signal);
    try {
      const response = await options.fetch(attemptRequest);
      return { kind: 'response', response };
    } catch (error) {
      if (signal.aborted) {
        throw abortReason(signal);
      }
      if (isNetworkError(error)) {
        return { kind: 'network-error', error };
      }
      throw error;
    }
  }

  return async (request) => {
    const deadlineEpochMs = timers.nowEpochMs() + options.timeoutMs;
    const signal = AbortSignal.any([request.signal, timers.timeout(options.timeoutMs)]);

    for (let attemptNumber = 1; ; attemptNumber += 1) {
      const attempt = await send(request, signal);
      if (attempt.kind === 'response' && !(await isRetryableResponse(attempt.response))) {
        return attempt.response;
      }
      if (attemptNumber >= policy.maxAttempts) {
        return settle(attempt);
      }
      const delayMs =
        (attempt.kind === 'response'
          ? retryAfterDelayMs(attempt.response.headers.get('retry-after'), timers.nowEpochMs())
          : undefined) ?? backoffDelayMs(attemptNumber, policy, options.random);
      if (timers.nowEpochMs() + delayMs >= deadlineEpochMs) {
        return settle(attempt);
      }
      if (attempt.kind === 'response') {
        // Drained, not cancelled, to release the connection: cancelling a body that was cloned
        // waits for the clone to be cancelled too. Retried responses are short problem bodies,
        // and one that fails to drain is discarded all the same, so that failure is ignored.
        await attempt.response.arrayBuffer().catch(() => undefined);
      }
      await timers.sleep(delayMs, signal);
    }
  };
}
