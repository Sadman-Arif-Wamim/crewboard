import { describe, expect, it } from 'vitest';
import document from '../openapi.json' with { type: 'json' };
import {
  createCrewboardClient,
  IdempotentWriteError,
  type CrewboardClient,
  type CrewboardClientOptions,
} from './client.ts';
import {
  createFakeTimers,
  hangUntilAborted,
  jsonResponse,
  problemResponse,
  recordingFetch,
  type FakeTimers,
  type RecordingFetch,
} from './test-support/fakes.ts';

const baseUrl = 'https://crewboard.example';
const ok = () => jsonResponse(200, { status: 'ok' });
const networkError = () => new TypeError('fetch failed');

function aClient(
  recording: RecordingFetch,
  timers: FakeTimers,
  options: Partial<CrewboardClientOptions> = {},
): CrewboardClient {
  let keys = 0;
  return createCrewboardClient({
    baseUrl,
    fetch: recording.fetch,
    timers,
    random: () => 0.5,
    createIdempotencyKey: () => `example-key-${String((keys += 1))}`,
    ...options,
  });
}

type UntypedWrite = (
  url: string,
  init?: {
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly params?: { readonly path?: Record<string, string> };
  },
) => Promise<{ readonly response: Response; readonly idempotencyKey: string }>;

/**
 * The write methods with their types removed, so these tests can exercise them on an example path
 * that is not in the API's description. Safe: at run time they forward any path to openapi-fetch.
 */
function untypedPost(client: CrewboardClient): UntypedWrite {
  return client.POST as unknown as UntypedWrite;
}

describe('createCrewboardClient', () => {
  it('calls an endpoint and parses its typed response', async () => {
    const recording = recordingFetch([ok()]);
    const result = await aClient(recording, createFakeTimers()).GET('/healthz');

    expect(result.data).toEqual({ status: 'ok' });
    expect(recording.requests).toMatchObject([{ method: 'GET', url: `${baseUrl}/healthz` }]);
  });

  it('calls every endpoint in the OpenAPI description', async () => {
    const operations = Object.entries(document.paths).flatMap(([path, item]) =>
      Object.keys(item).map((method) => ({ path, method: method.toUpperCase() })),
    );
    expect(operations.length).toBeGreaterThan(0);

    for (const { path, method } of operations) {
      const recording = recordingFetch([ok()]);
      const client = aClient(recording, createFakeTimers());
      // Safe: the description's methods are those the client exposes; anything else fails below.
      const call = (client as unknown as Record<string, UntypedWrite | undefined>)[method];
      expect(call, `${method} ${path}`).toBeTypeOf('function');
      // Fills each path parameter, such as {passkey_id}, with an example value.
      const names = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name ?? '');
      const pathParams = Object.fromEntries(names.map((name) => [name, `example-${name}`]));
      await call?.(path, { params: { path: pathParams } });
      const expectedPath = path.replace(/\{(\w+)\}/g, (_match, name: string) => `example-${name}`);
      expect(recording.requests, `${method} ${path}`).toMatchObject([
        { method, url: `${baseUrl}${expectedPath}` },
      ]);
    }
  });

  it('refuses a maxAttempts that is not a positive integer', () => {
    const recording = recordingFetch([ok()]);
    expect(() => aClient(recording, createFakeTimers(), { maxAttempts: 0 })).toThrow(RangeError);
    expect(() => aClient(recording, createFakeTimers(), { maxAttempts: 1.5 })).toThrow(RangeError);
  });

  it('refuses a timeout that is not a positive integer', () => {
    const recording = recordingFetch([ok()]);
    expect(() => aClient(recording, createFakeTimers(), { timeoutMs: 0 })).toThrow(RangeError);
  });
});

describe('idempotency keys', () => {
  it('sends a new key with a write and returns it with the result', async () => {
    const recording = recordingFetch([jsonResponse(201, { id: 'example-id' })]);
    const result = await untypedPost(aClient(recording, createFakeTimers()))('/tickets', {
      body: { title: 'Example' },
    });

    expect(result.idempotencyKey).toBe('example-key-1');
    expect(recording.requests[0]?.headers.get('idempotency-key')).toBe('example-key-1');
    expect(recording.requests[0]?.body).toBe('{"title":"Example"}');
  });

  it('gives each write its own key', async () => {
    const recording = recordingFetch([jsonResponse(201, {})]);
    const post = untypedPost(aClient(recording, createFakeTimers()));
    await post('/tickets');
    await post('/tickets');

    expect(recording.requests.map((request) => request.headers.get('idempotency-key'))).toEqual([
      'example-key-1',
      'example-key-2',
    ]);
  });

  it("keeps the caller's own key, whatever the header's case", async () => {
    const recording = recordingFetch([jsonResponse(201, {})]);
    const result = await untypedPost(aClient(recording, createFakeTimers()))('/tickets', {
      headers: { 'Idempotency-Key': 'example-caller-key' },
    });

    expect(result.idempotencyKey).toBe('example-caller-key');
    expect(recording.requests[0]?.headers.get('idempotency-key')).toBe('example-caller-key');
  });

  it('sends the same key and body on every retry of a write', async () => {
    const recording = recordingFetch([networkError(), problemResponse(503, undefined), ok()]);
    const result = await untypedPost(aClient(recording, createFakeTimers()))('/tickets', {
      body: { title: 'Example' },
    });

    expect(result.response.status).toBe(200);
    expect(result.idempotencyKey).toBe('example-key-1');
    expect(recording.requests.map((request) => request.headers.get('idempotency-key'))).toEqual([
      'example-key-1',
      'example-key-1',
      'example-key-1',
    ]);
    expect(new Set(recording.requests.map((request) => request.body))).toEqual(
      new Set(['{"title":"Example"}']),
    );
  });

  it('throws an IdempotentWriteError with the key when a write never gets a response', async () => {
    const failure = networkError();
    const recording = recordingFetch([failure]);
    const write = untypedPost(aClient(recording, createFakeTimers()))('/tickets');

    await expect(write).rejects.toThrow(IdempotentWriteError);
    await expect(write).rejects.toMatchObject({ idempotencyKey: 'example-key-1', cause: failure });
    expect(recording.requests).toHaveLength(3);
  });

  it('sends no key with a read', async () => {
    const recording = recordingFetch([ok()]);
    await aClient(recording, createFakeTimers()).GET('/healthz');

    expect(recording.requests[0]?.headers.has('idempotency-key')).toBe(false);
  });
});

describe('retries', () => {
  it('retries a network error with jittered exponential backoff', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([networkError(), networkError(), ok()]);
    const result = await aClient(recording, timers).GET('/healthz');

    expect(result.data).toEqual({ status: 'ok' });
    // Ceilings of 200 ms then 400 ms, each scaled by the injected random value of 0.5.
    expect(timers.sleepsMs).toEqual([100, 200]);
  });

  it('caps the backoff ceiling at five seconds', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([networkError()]);
    const client = aClient(recording, timers, { maxAttempts: 8, random: () => 0.999 });

    await expect(client.GET('/healthz')).rejects.toThrow(TypeError);
    expect(timers.sleepsMs).toEqual([199, 399, 799, 1598, 3196, 4995, 4995]);
  });

  it.each([
    ['429', () => problemResponse(429, undefined)],
    ['503', () => problemResponse(503, undefined)],
    ['409 IdempotencyKeyInFlight', () => problemResponse(409, 'IdempotencyKeyInFlight')],
  ])('retries a %s response', async (_name, retryable) => {
    const recording = recordingFetch([retryable(), ok()]);
    const result = await aClient(recording, createFakeTimers()).GET('/healthz');

    expect(result.data).toEqual({ status: 'ok' });
    expect(recording.requests).toHaveLength(2);
  });

  it.each([
    ['400', () => problemResponse(400, undefined)],
    ['401', () => problemResponse(401, 'Unauthenticated')],
    ['404', () => problemResponse(404, undefined)],
    ['409 with another code', () => problemResponse(409, 'CycleDetected')],
    ['409 that is not a problem', () => jsonResponse(409, { code: 'IdempotencyKeyInFlight' })],
    ['422 IdempotencyKeyReused', () => problemResponse(422, 'IdempotencyKeyReused')],
    ['500', () => problemResponse(500, undefined)],
  ])('never retries a %s response', async (_name, final) => {
    const recording = recordingFetch([final(), ok()]);
    const result = await aClient(recording, createFakeTimers()).GET('/healthz');

    expect(result.error).toBeDefined();
    expect(recording.requests).toHaveLength(1);
  });

  it('can still read a 409 body it inspected and chose not to retry', async () => {
    const recording = recordingFetch([problemResponse(409, 'CycleDetected')]);
    const result = await aClient(recording, createFakeTimers()).GET('/healthz');

    expect(result.error).toMatchObject({ code: 'CycleDetected' });
  });

  it('waits as long as a Retry-After in seconds says', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([
      problemResponse(503, undefined, { 'retry-after': '2' }),
      ok(),
    ]);
    await aClient(recording, timers).GET('/healthz');

    expect(timers.sleepsMs).toEqual([2_000]);
  });

  it('waits until a Retry-After date', async () => {
    const timers = createFakeTimers(Date.UTC(2026, 11, 5, 12, 0, 0));
    const recording = recordingFetch([
      problemResponse(429, undefined, { 'retry-after': 'Sat, 05 Dec 2026 12:00:03 GMT' }),
      ok(),
    ]);
    await aClient(recording, timers).GET('/healthz');

    expect(timers.sleepsMs).toEqual([3_000]);
  });

  it('falls back to backoff when Retry-After cannot be read', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([
      problemResponse(503, undefined, { 'retry-after': 'soon' }),
      ok(),
    ]);
    await aClient(recording, timers).GET('/healthz');

    expect(timers.sleepsMs).toEqual([100]);
  });

  it('returns the last response once maxAttempts is reached', async () => {
    const recording = recordingFetch([problemResponse(503, undefined)]);
    const result = await aClient(recording, createFakeTimers(), { maxAttempts: 4 }).GET('/readyz');

    expect(result.response.status).toBe(503);
    expect(result.error).toMatchObject({ status: 503 });
    expect(recording.requests).toHaveLength(4);
  });

  it('makes one attempt when maxAttempts is 1', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([problemResponse(503, undefined), ok()]);
    const result = await aClient(recording, timers, { maxAttempts: 1 }).GET('/healthz');

    expect(result.response.status).toBe(503);
    expect(timers.sleepsMs).toEqual([]);
  });

  it('gives up rather than wait past the overall timeout', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([
      problemResponse(503, undefined, { 'retry-after': '30' }),
      ok(),
    ]);
    const result = await aClient(recording, timers, { timeoutMs: 10_000 }).GET('/healthz');

    expect(result.response.status).toBe(503);
    expect(recording.requests).toHaveLength(1);
    expect(timers.sleepsMs).toEqual([]);
  });

  it('aborts an attempt that outlives the overall timeout, without retrying', async () => {
    const timers = createFakeTimers();
    const recording = recordingFetch([
      (request) => {
        timers.advanceMs(10_000);
        return hangUntilAborted(request);
      },
      ok(),
    ]);
    const call = aClient(recording, timers, { timeoutMs: 10_000 }).GET('/healthz');

    await expect(call).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(recording.requests).toHaveLength(1);
  });

  it("stops at once when the caller's signal aborts", async () => {
    const controller = new AbortController();
    const recording = recordingFetch([
      (request) => {
        controller.abort(new Error('example caller abort'));
        return hangUntilAborted(request);
      },
      ok(),
    ]);
    const call = aClient(recording, createFakeTimers()).GET('/healthz', {
      signal: controller.signal,
    });

    await expect(call).rejects.toThrow('example caller abort');
    expect(recording.requests).toHaveLength(1);
  });

  it('does not retry an error that is not a network failure', async () => {
    const recording = recordingFetch([new RangeError('example bug'), ok()]);

    await expect(aClient(recording, createFakeTimers()).GET('/healthz')).rejects.toThrow(
      RangeError,
    );
    expect(recording.requests).toHaveLength(1);
  });
});

describe('authorize', () => {
  it('adds its headers to the request', async () => {
    const recording = recordingFetch([ok()]);
    const client = aClient(recording, createFakeTimers(), {
      authorize: () => ({ authorization: 'Bearer example-token' }),
    });
    await client.GET('/healthz');

    expect(recording.requests[0]?.headers.get('authorization')).toBe('Bearer example-token');
  });

  it('runs before every attempt, so a retry can carry a fresh token', async () => {
    let issued = 0;
    const seen: { readonly method: string; readonly url: string }[] = [];
    const recording = recordingFetch([problemResponse(503, undefined), ok()]);
    const client = aClient(recording, createFakeTimers(), {
      authorize: async ({ method, url }) => {
        seen.push({ method, url });
        issued += 1;
        return Promise.resolve({ authorization: `Bearer example-token-${String(issued)}` });
      },
    });
    await untypedPost(client)('/tickets');

    expect(recording.requests.map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer example-token-1',
      'Bearer example-token-2',
    ]);
    expect(seen).toEqual([
      { method: 'POST', url: `${baseUrl}/tickets` },
      { method: 'POST', url: `${baseUrl}/tickets` },
    ]);
  });

  it('sends nothing when it fails', async () => {
    const recording = recordingFetch([ok()]);
    const client = aClient(recording, createFakeTimers(), {
      authorize: () => Promise.reject(new Error('example sign-in required')),
    });

    await expect(client.GET('/healthz')).rejects.toThrow('example sign-in required');
    expect(recording.requests).toHaveLength(0);
  });
});
