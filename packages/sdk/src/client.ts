import createClient, {
  mergeHeaders,
  type Client,
  type FetchResponse,
  type MaybeOptionalInit,
} from 'openapi-fetch';
import type { paths } from './generated/schema.ts';
import { createRetryingFetch, type Authorize, type Fetch, type RetryPolicy } from './retry.ts';
import { systemTimers, type Timers } from './timers.ts';

type MediaType = `${string}/${string}`;
type WriteMethod = 'post' | 'put' | 'patch' | 'delete';

/** The paths that have an operation for `Method`. */
type PathsWith<Method extends string> = {
  [Path in keyof paths]: paths[Path] extends { [M in Method]: unknown } ? Path : never;
}[keyof paths];

/** The operation for `Method` at `Path`, narrowed to the object type openapi-fetch expects. */
type Operation<
  Path extends keyof paths,
  Method extends WriteMethod,
> = paths[Path][Method] extends infer Op extends Record<string | number, unknown> ? Op : never;

type RequiredKeys<T> = {
  [K in keyof T]-?: Record<string, never> extends Pick<T, K> ? never : K;
}[keyof T];

/** The options argument is optional exactly when nothing in it is required, as in openapi-fetch. */
type InitParam<Init> =
  RequiredKeys<Init> extends never
    ? [(Init & Record<string, unknown>)?]
    : [Init & Record<string, unknown>];

/** A write's result: openapi-fetch's, plus the key it was sent with, to retry it later. */
export type WriteResult<Response> = Response & { readonly idempotencyKey: string };

/** A write method. It sends the caller's `Idempotency-Key` header, or a new key if there is none. */
export type WriteMethodCall<Method extends WriteMethod> = <
  Path extends PathsWith<Method>,
  Init extends MaybeOptionalInit<paths[Path], Method>,
>(
  url: Path,
  ...init: InitParam<Init>
) => Promise<WriteResult<FetchResponse<Operation<Path, Method>, Init, MediaType>>>;

/** A typed client for every endpoint in the API's OpenAPI description. */
export interface CrewboardClient {
  readonly GET: Client<paths>['GET'];
  readonly POST: WriteMethodCall<'post'>;
  readonly PUT: WriteMethodCall<'put'>;
  readonly PATCH: WriteMethodCall<'patch'>;
  readonly DELETE: WriteMethodCall<'delete'>;
}

export interface CrewboardClientOptions {
  /** Where the API is served, such as `https://crewboard.example`. */
  readonly baseUrl: string;
  /** Adds authentication headers to every attempt. */
  readonly authorize?: Authorize;
  /** Bounds each call, retries included. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
  /** Attempts per call, the first included. Defaults to 3; 1 turns retries off. */
  readonly maxAttempts?: number;
  /** Defaults to the global `fetch`. */
  readonly fetch?: Fetch;
  /** Defaults to the real timers; tests pass fake ones. */
  readonly timers?: Timers;
  /** A number in [0, 1), for retry jitter. Defaults to `Math.random`. */
  readonly random?: () => number;
  /** Defaults to a random UUID from Web Crypto. */
  readonly createIdempotencyKey?: () => string;
}

export const defaultTimeoutMs = 30_000;
export const defaultMaxAttempts = 3;
const backoff = { baseDelayMs: 200, maxDelayMs: 5_000 } as const;

/** Thrown when a write fails without a response, with the key to retry it under later. */
export class IdempotentWriteError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string, cause: unknown) {
    super('The write did not complete. Retry it with the same idempotency key.', { cause });
    this.name = 'IdempotentWriteError';
    this.idempotencyKey = idempotencyKey;
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}.`);
  }
}

/** Creates a client for the crewboard API. It runs in browsers and in Node.js alike. */
export function createCrewboardClient(options: CrewboardClientOptions): CrewboardClient {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const policy: RetryPolicy = {
    maxAttempts: options.maxAttempts ?? defaultMaxAttempts,
    ...backoff,
  };
  assertPositiveInteger('timeoutMs', timeoutMs);
  assertPositiveInteger('maxAttempts', policy.maxAttempts);
  const createIdempotencyKey =
    options.createIdempotencyKey ?? (() => globalThis.crypto.randomUUID());
  const fetchOnce: Fetch = options.fetch ?? ((request) => globalThis.fetch(request));

  const client = createClient<paths>({
    baseUrl: options.baseUrl,
    fetch: createRetryingFetch({
      fetch: fetchOnce,
      timers: options.timers ?? systemTimers,
      random: options.random ?? Math.random,
      policy,
      timeoutMs,
      authorize: options.authorize,
    }),
  });

  function writeMethod<Method extends WriteMethod>(method: Method): WriteMethodCall<Method> {
    const call = async (url: string, init: { readonly headers?: unknown } = {}) => {
      // Safe: the public type of each write method checks `init` against the operation first.
      const headers = mergeHeaders(init.headers as Parameters<typeof mergeHeaders>[0]);
      const idempotencyKey = headers.get('idempotency-key') ?? createIdempotencyKey();
      headers.set('idempotency-key', idempotencyKey);
      try {
        // Safe: `url` and `init` are the arguments of the typed write method being forwarded.
        const result = await client.request(method, url as never, { ...init, headers } as never);
        return { ...result, idempotencyKey };
      } catch (error) {
        throw new IdempotentWriteError(idempotencyKey, error);
      }
    };
    // Safe: `call` takes and returns exactly what openapi-fetch's typed method would, plus the
    // idempotency key that WriteMethodCall adds to the result. The API has no write endpoint
    // yet, so every write path is `never` and the rule sees the assertion as redundant; it stops
    // being redundant with the first write endpoint.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    return call as unknown as WriteMethodCall<Method>;
  }

  return {
    GET: client.GET,
    POST: writeMethod('post'),
    PUT: writeMethod('put'),
    PATCH: writeMethod('patch'),
    DELETE: writeMethod('delete'),
  };
}
