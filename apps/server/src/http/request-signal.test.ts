import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { ClientDisconnected, RequestTimedOut, requestSignalOf } from './request-signal.ts';

const timeoutMs = 1_000;

let server: FastifyInstance;
let signals: AbortSignal[];

/** Resolves never; rejects with the signal's reason once it aborts, as an aborted query does. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(signal.reason as Error);
    });
  });
}

beforeEach(async () => {
  // Only timers: Fastify's injected requests run on setImmediate, which must stay real.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  signals = [];
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: timeoutMs },
    {
      checkDatabase: () => Promise.resolve(),
      auth: unavailableAuthDeps(),
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
  server.get('/quick', (request) => {
    signals.push(requestSignalOf(request));
    return { done: true };
  });
  server.get('/waits', (request) => {
    const signal = requestSignalOf(request);
    signals.push(signal);
    return untilAborted(signal);
  });
  server.get('/streams', { config: { streaming: true } }, async (request) => {
    const signal = requestSignalOf(request);
    signals.push(signal);
    await vi.advanceTimersByTimeAsync(timeoutMs * 2);
    return { aborted: signal.aborted };
  });
  server.get('/disconnects', (request, reply) => {
    signals.push(requestSignalOf(request));
    reply.raw.emit('close');
    return { done: true };
  });
});

afterEach(async () => {
  await server.close();
  vi.useRealTimers();
});

describe('the request signal', () => {
  it('never aborts for a request answered in time, even after the timeout passes', async () => {
    const response = await server.inject({ method: 'GET', url: '/quick' });
    await vi.advanceTimersByTimeAsync(timeoutMs * 2);

    expect(response.statusCode).toBe(200);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('never times out the signal of a streaming route', async () => {
    const response = await server.inject({ method: 'GET', url: '/streams' });

    expect(response.json()).toEqual({ aborted: false });
  });

  it('aborts a request that runs past the timeout, which is answered with 503', async () => {
    const pending = server.inject({ method: 'GET', url: '/waits' });
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;

    expect(signals[0]?.reason).toBeInstanceOf(RequestTimedOut);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 503,
      detail: 'The request took too long. Retry it.',
    });
  });

  it('aborts when the response closes before it was sent, as when the client disconnects', async () => {
    await expect(server.inject({ method: 'GET', url: '/disconnects' })).rejects.toThrow(
      'destroyed before completion',
    );

    expect(signals[0]?.reason).toBeInstanceOf(ClientDisconnected);
  });

  it('gives each request a signal of its own', async () => {
    await server.inject({ method: 'GET', url: '/quick' });
    await server.inject({ method: 'GET', url: '/quick' });

    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
  });
});
