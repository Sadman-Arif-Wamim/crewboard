// Over a real socket, because what aborts a request's signal depends on Node.js's own events:
// reading a request's body must not abort it, and a client that disconnects must.
import type { ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { anExampleContext, exampleWriteDeps } from '../test-support/writes.ts';
import { writeRoute } from './idempotency.ts';
import { ClientDisconnected, requestSignalOf } from './request-signal.ts';

const disconnectedMessage = 'the client disconnected before the response';

/** A promise and the function that resolves it. */
function aLatch<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

let server: FastifyInstance;
let url: string;
let logs: Record<string, unknown>[];
let responses: ServerResponse[];
let started: ReturnType<typeof aLatch<AbortSignal>>;
let disconnectLogged: ReturnType<typeof aLatch<undefined>>;

beforeEach(async () => {
  logs = [];
  responses = [];
  started = aLatch<AbortSignal>();
  disconnectLogged = aLatch<undefined>();
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        // Safe: pino writes exactly one JSON object per line.
        const entry = JSON.parse(line) as Record<string, unknown>;
        logs.push(entry);
        if (entry['msg'] === disconnectedMessage) {
          disconnectLogged.resolve(undefined);
        }
      }
      done();
    },
  });
  server = await buildServer(
    { logLevel: 'info', requestTimeoutMs: 10_000, logStream },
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
  server.addHook('onRequest', async (_request, reply) => {
    responses.push(reply.raw);
  });
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(5));
  writeRoute(server, exampleWriteDeps(anExampleContext(ids)), {
    method: 'POST',
    url: '/example-writes',
    summary: 'A write that waits for its client',
    body: z.object({ wait: z.enum(['briefly', 'until-aborted']) }),
    response: { 200: z.object({ aborted: z.boolean() }) },
    handler: async ({ request, body }) => {
      const signal = requestSignalOf(request);
      started.resolve(signal);
      if (body.wait === 'briefly') {
        await sleep(100);
        return { status: 200, body: { aborted: signal.aborted } };
      }
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      });
    },
  });
  await server.listen({ host: '127.0.0.1', port: 0 });
  // Safe: a server listening on TCP has an AddressInfo address.
  const { port } = server.server.address() as AddressInfo;
  url = `http://127.0.0.1:${String(port)}/example-writes`;
});

afterEach(async () => {
  await server.close();
});

const headers = { 'content-type': 'application/json', 'idempotency-key': '"example-key"' };

describe('the request signal over a real socket', () => {
  it('stays unaborted after the body is read, while the client waits', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ wait: 'briefly' }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ aborted: false });
  });

  it('aborts when the client disconnects, and writes no response, logging only at info', async () => {
    const client = httpRequest(url, { method: 'POST', headers });
    client.on('error', () => undefined);
    client.end(JSON.stringify({ wait: 'until-aborted' }));

    const signal = await started.promise;
    client.destroy();
    await disconnectLogged.promise;

    expect(signal.reason).toBeInstanceOf(ClientDisconnected);
    expect(responses[0]?.writableEnded).toBe(false);
    expect(logs.find((entry) => entry['msg'] === disconnectedMessage)?.['level']).toBe(30);
    expect(logs.filter((entry) => Number(entry['level']) >= 40)).toEqual([]);
  });
});
