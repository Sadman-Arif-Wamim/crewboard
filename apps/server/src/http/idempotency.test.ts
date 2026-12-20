import { TicketId, err, ok } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import type { OpenAPIV3_1 } from 'openapi-types';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { anExampleContext, exampleWriteDeps } from '../test-support/writes.ts';
import {
  parseIdempotencyKey,
  resultResponse,
  writeRoute,
  type WriteDeps,
  type WriteInput,
  type WriteResponse,
} from './idempotency.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(12),
);

const servers: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function aServer(): Promise<FastifyInstance> {
  const server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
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
  servers.push(server);
  return server;
}

const ticketBody = z.object({ title: z.string().min(1) });
const ticketCreated = z.object({ id: z.string() });

/** A create-ticket endpoint that counts how often its handler ran. */
async function aTicketServer(
  deps: WriteDeps = exampleWriteDeps(anExampleContext(ids)),
  handler: (input: WriteInput<z.output<typeof ticketBody>>) => Promise<WriteResponse> = ({
    body,
  }) =>
    Promise.resolve({
      status: 201,
      headers: { location: `/tickets/${body.title}` },
      body: { id: body.title },
    }),
): Promise<{ readonly server: FastifyInstance; readonly runs: () => number }> {
  const server = await aServer();
  let runs = 0;
  writeRoute(server, deps, {
    method: 'POST',
    url: '/tickets',
    summary: 'Creates a ticket',
    description: 'Answers 201 with the example ticket.',
    body: ticketBody,
    response: { 201: ticketCreated },
    handler: (input) => {
      runs += 1;
      return handler(input);
    },
  });
  return { server, runs: () => runs };
}

function postTicket(
  server: FastifyInstance,
  payload: unknown,
  key: string | null = '"example-key"',
) {
  return server.inject({
    method: 'POST',
    url: '/tickets',
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: payload as Record<string, unknown>,
  });
}

describe('parseIdempotencyKey', () => {
  it.each([
    ['"8e03978e-40d5-43e8-bc93-6894a57f9324"', '8e03978e-40d5-43e8-bc93-6894a57f9324'],
    ['8e03978e-40d5-43e8-bc93-6894a57f9324', '8e03978e-40d5-43e8-bc93-6894a57f9324'],
    ['"with space"', 'with space'],
    ['"escaped \\" quote"', 'escaped " quote'],
    ['  "padded"  ', 'padded'],
    [`"${'k'.repeat(255)}"`, 'k'.repeat(255)],
  ])('accepts %s', (header, key) => {
    expect(parseIdempotencyKey(header)).toEqual({ ok: true, value: key });
  });

  it.each([
    ['missing', undefined],
    ['repeated', ['"a"', '"b"']],
    ['empty', '""'],
    ['too long', `"${'k'.repeat(256)}"`],
    ['unquoted with a space', 'two words'],
    ['joined from two headers', '"a", "b"'],
    ['not ASCII', '"clé"'],
    ['a lone backslash', '"a\\b"'],
  ] as const)('refuses a key that is %s', (_case, header) => {
    expect(parseIdempotencyKey(header)).toMatchObject({ ok: false });
  });
});

describe('the write guard', () => {
  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'refuses a %s route registered without writeRoute',
    async (method) => {
      const server = await aServer();
      expect(() => server[method]('/test/raw', () => ({}))).toThrow(
        /registered without writeRoute/,
      );
    },
  );

  it('refuses a write method hidden in a list of methods', async () => {
    const server = await aServer();
    expect(() =>
      server.route({ method: ['GET', 'POST'], url: '/test/mixed', handler: () => ({}) }),
    ).toThrow(/registered without writeRoute/);
  });

  it('leaves read routes alone', async () => {
    const server = await aServer();
    expect(() => server.get('/test/read', () => ({}))).not.toThrow();
  });

  it('accepts a route registered with writeRoute', async () => {
    await expect(aTicketServer()).resolves.toBeDefined();
  });
});

describe('a write route', () => {
  it('refuses a request without an Idempotency-Key, before running the handler', async () => {
    const { server, runs } = await aTicketServer();
    const response = await postTicket(server, { title: 'A' }, null);
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({
      type: 'urn:crewboard:problem:IdempotencyKeyRequired',
      code: 'IdempotencyKeyRequired',
      status: 400,
      instance: '/tickets',
    });
    expect(runs()).toBe(0);
  });

  it('refuses a malformed Idempotency-Key', async () => {
    const { server, runs } = await aTicketServer();
    const response = await postTicket(server, { title: 'A' }, 'two words');
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'IdempotencyKeyRequired' });
    expect(runs()).toBe(0);
  });

  it('refuses a request whose sender is not established', async () => {
    const { server, runs } = await aTicketServer({
      ...exampleWriteDeps(anExampleContext(ids)),
      requestContextOf: () =>
        Promise.resolve(err({ code: 'Unauthenticated', message: 'Sign in first.' })),
    });
    const response = await postTicket(server, { title: 'A' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'Unauthenticated', detail: 'Sign in first.' });
    expect(runs()).toBe(0);
  });

  it('runs the handler and sends its response, with no replay marker', async () => {
    const { server, runs } = await aTicketServer();
    const response = await postTicket(server, { title: 'A' });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ id: 'A' });
    expect(response.headers['location']).toBe('/tickets/A');
    expect(response.headers['idempotent-replayed']).toBeUndefined();
    expect(runs()).toBe(1);
  });

  it('replays the stored response, Location included, for the same request', async () => {
    const { server, runs } = await aTicketServer();
    const first = await postTicket(server, { title: 'A' });
    const second = await postTicket(server, { title: 'A' });
    expect(second.statusCode).toBe(first.statusCode);
    expect(second.json()).toEqual(first.json());
    expect(second.headers['location']).toBe('/tickets/A');
    expect(second.headers['content-type']).toMatch(/^application\/json/);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(runs()).toBe(1);
  });

  it('replays the same JSON sent with its keys in another order', async () => {
    const { server, runs } = await aTicketServer();
    await postTicket(server, { title: 'A', priority: 1 });
    const second = await postTicket(server, { priority: 1, title: 'A' });
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(runs()).toBe(1);
  });

  it('refuses the same key for a different body with 422', async () => {
    const { server, runs } = await aTicketServer();
    await postTicket(server, { title: 'A' });
    const response = await postTicket(server, { title: 'B' });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'IdempotencyKeyReused' });
    expect(runs()).toBe(1);
  });

  it('fingerprints fields the schema strips, so a changed one is a different request', async () => {
    const { server, runs } = await aTicketServer();
    await postTicket(server, { title: 'A', note: 'first' });
    const response = await postTicket(server, { title: 'A', note: 'second' });
    expect(response.statusCode).toBe(422);
    expect(runs()).toBe(1);
  });

  it('refuses a repeat that arrives while the first request runs with 409', async () => {
    let release = (): void => undefined;
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { server, runs } = await aTicketServer(undefined, async ({ body }) => {
      started();
      await finish;
      return { status: 201, body: { id: body.title } };
    });

    const first = postTicket(server, { title: 'A' });
    await running;
    const second = await postTicket(server, { title: 'A' });
    release();

    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'IdempotencyKeyInFlight' });
    expect((await first).statusCode).toBe(201);
    expect(runs()).toBe(1);
  });

  it('keeps two callers that choose the same key apart', async () => {
    const server = await aServer();
    const shared = exampleWriteDeps(anExampleContext(ids));
    const firstCaller = anExampleContext(ids);
    const secondCaller = { ...firstCaller, principal: anExampleContext(ids).principal };
    let runs = 0;
    writeRoute(
      server,
      {
        ...shared,
        requestContextOf: (request) =>
          Promise.resolve(
            ok({
              ...(request.headers['x-test-caller'] === 'second' ? secondCaller : firstCaller),
              role: 'admin' as const,
            }),
          ),
      },
      {
        method: 'POST',
        url: '/tickets',
        summary: 'Creates a ticket',
        body: ticketBody,
        response: { 201: ticketCreated },
        handler: ({ body }) => {
          runs += 1;
          return Promise.resolve({ status: 201, body: { id: `${body.title}-${String(runs)}` } });
        },
      },
    );
    const asCaller = (caller: string, title: string) =>
      server.inject({
        method: 'POST',
        url: '/tickets',
        headers: { 'idempotency-key': '"shared-key"', 'x-test-caller': caller },
        payload: { title },
      });

    const first = await asCaller('first', 'A');
    const second = await asCaller('second', 'B');

    expect(first.json()).toEqual({ id: 'A-1' });
    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual({ id: 'B-2' });
    expect(second.headers['idempotent-replayed']).toBeUndefined();
  });

  it('stores and replays a domain failure as a problem', async () => {
    const ticketId = TicketId.generate(ids);
    const { server, runs } = await aTicketServer(undefined, ({ request }) =>
      Promise.resolve(
        resultResponse(
          request,
          err({ code: 'BlockReasonRequired', message: 'Reason.', ticketId }),
          {
            status: 201,
          },
        ),
      ),
    );
    const first = await postTicket(server, { title: 'A' });
    const second = await postTicket(server, { title: 'A' });
    expect(first.statusCode).toBe(422);
    expect(first.json()).toMatchObject({ code: 'BlockReasonRequired', ticketId });
    expect(second.statusCode).toBe(422);
    expect(second.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(runs()).toBe(1);
  });

  it('replays a response without a body', async () => {
    const { server } = await aTicketServer(undefined, () => Promise.resolve({ status: 204 }));
    await postTicket(server, { title: 'A' });
    const second = await postTicket(server, { title: 'A' });
    expect(second.statusCode).toBe(204);
    expect(second.body).toBe('');
    expect(second.headers['idempotent-replayed']).toBe('true');
  });

  it('stores the body as the response schema serialized it', async () => {
    const { server } = await aTicketServer(undefined, ({ body }) =>
      Promise.resolve({ status: 201, body: { id: body.title, internal: 'not in the schema' } }),
    );
    const first = await postTicket(server, { title: 'A' });
    const second = await postTicket(server, { title: 'A' });
    expect(first.json()).toEqual({ id: 'A' });
    expect(second.json()).toEqual({ id: 'A' });
  });

  it('stores nothing when the handler fails, so a retry runs it again', async () => {
    let failures = 1;
    const { server, runs } = await aTicketServer(undefined, ({ body }) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error('example infrastructure fault'));
      }
      return Promise.resolve({ status: 201, body: { id: body.title } });
    });
    const failed = await postTicket(server, { title: 'A' });
    const retried = await postTicket(server, { title: 'A' });
    expect(failed.statusCode).toBe(500);
    expect(retried.statusCode).toBe(201);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
    expect(runs()).toBe(2);
  });

  it('refuses a body that cannot be fingerprinted', async () => {
    const { server, runs } = await aTicketServer();
    const response = await postTicket(server, { title: 'a\u0000b' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'UnfingerprintableBody' });
    expect(runs()).toBe(0);
  });

  it('documents the header and the idempotency responses in OpenAPI', async () => {
    const { server } = await aTicketServer();
    await server.ready();
    const document = server.swagger() as OpenAPIV3_1.Document;
    const operation = document.paths?.['/tickets']?.post;
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ in: 'header', name: 'idempotency-key', required: true }),
      ]),
    );
    expect(Object.keys(operation?.responses ?? {})).toEqual(
      expect.arrayContaining(['201', '400', '401', '409', '422']),
    );
    expect(operation?.description).toBe('Answers 201 with the example ticket.');
  });
});
