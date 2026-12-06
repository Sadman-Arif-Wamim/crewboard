import type { Fetch } from '../retry.ts';
import type { Timers } from '../timers.ts';
import { abortReason } from '../timers.ts';

/** Timers that never really wait: `sleep` moves the clock forward and resolves at once. */
export interface FakeTimers extends Timers {
  /** Every `sleep` duration requested, in order. */
  readonly sleepsMs: readonly number[];
  /** Moves the clock forward, firing every timeout that falls due. */
  advanceMs(durationMs: number): void;
}

export function createFakeTimers(startEpochMs = Date.UTC(2026, 11, 5)): FakeTimers {
  let nowEpochMs = startEpochMs;
  const sleepsMs: number[] = [];
  let timeouts: { readonly dueEpochMs: number; readonly controller: AbortController }[] = [];

  const advanceMs = (durationMs: number): void => {
    nowEpochMs += durationMs;
    const due = timeouts.filter((timeout) => timeout.dueEpochMs <= nowEpochMs);
    timeouts = timeouts.filter((timeout) => timeout.dueEpochMs > nowEpochMs);
    for (const timeout of due) {
      timeout.controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    }
  };

  return {
    sleepsMs,
    advanceMs,
    nowEpochMs: () => nowEpochMs,
    sleep: (durationMs, signal) => {
      if (signal.aborted) {
        return Promise.reject(abortReason(signal));
      }
      sleepsMs.push(durationMs);
      advanceMs(durationMs);
      return Promise.resolve();
    },
    timeout: (durationMs) => {
      const controller = new AbortController();
      timeouts.push({ dueEpochMs: nowEpochMs + durationMs, controller });
      return controller.signal;
    },
  };
}

/** What a recorded request looked like when it was sent. */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

export interface RecordingFetch {
  readonly fetch: Fetch;
  readonly requests: readonly RecordedRequest[];
}

/**
 * A `fetch` that records each request, then answers with the next reply in `replies`: a
 * response, or an error to throw. The last reply repeats once the list runs out.
 */
export function recordingFetch(
  replies: readonly (Response | Error | ((request: Request) => Promise<Response>))[],
): RecordingFetch {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    fetch: async (request) => {
      const reply = replies[Math.min(requests.length, replies.length - 1)];
      requests.push({
        method: request.method,
        url: request.url,
        headers: new Headers(request.headers),
        body: await request.clone().text(),
      });
      if (reply === undefined) {
        throw new Error('recordingFetch needs at least one reply.');
      }
      if (reply instanceof Error) {
        throw reply;
      }
      return typeof reply === 'function' ? reply(request) : reply.clone();
    },
  };
}

/** A reply that never answers, and rejects once the request is aborted. */
export function hangUntilAborted(request: Request): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (request.signal.aborted) {
      reject(abortReason(request.signal));
      return;
    }
    request.signal.addEventListener('abort', () => {
      reject(abortReason(request.signal));
    });
  });
}

export function jsonResponse(status: number, body: unknown, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...Object.fromEntries(new Headers(headers)) },
  });
}

export function problemResponse(
  status: number,
  code: string | undefined,
  headers: HeadersInit = {},
): Response {
  return new Response(
    JSON.stringify({
      type: code === undefined ? 'about:blank' : `urn:crewboard:problem:${code}`,
      title: 'Problem',
      status,
      detail: 'A problem for a test.',
      request_id: 'example-request-id',
      ...(code === undefined ? {} : { code }),
    }),
    {
      status,
      headers: {
        'content-type': 'application/problem+json',
        ...Object.fromEntries(new Headers(headers)),
      },
    },
  );
}
