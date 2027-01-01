import { connect } from 'node:net';
import { Writable } from 'node:stream';
import type { BlockersNotDone, CycleDetected, InvalidTransition } from '@crewboard/domain';
import { TicketId, err, ok } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { writeRoute } from './http/idempotency.ts';
import { sendResult, type KnownDomainError } from './http/problems.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { anExampleContext, exampleWriteDeps } from './test-support/writes.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './auth/unavailable.ts';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const servers: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Collects the server's JSON log lines. */
function aLogCollector() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line !== '') {
          // Safe: pino writes exactly one JSON object per line.
          lines.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      done();
    },
  });
  return { stream, lines };
}

async function aServer(
  deps: Partial<ServerDeps> = {},
  logStream = aLogCollector().stream,
): Promise<FastifyInstance> {
  const server = await buildServer(
    { logLevel: 'info', requestTimeoutMs: 10_000, logStream },
    {
      checkDatabase: () => Promise.resolve(),
      ...deps,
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

async function listenOnAnyPort(server: FastifyInstance): Promise<number> {
  await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('The server is not listening on a TCP port.');
  }
  return address.port;
}

interface RawConnection {
  readonly write: (bytes: string) => void;
  /** Everything the server sent, once it closes the connection. */
  readonly received: Promise<string>;
}

/** Opens a plain TCP connection, to send bytes no HTTP client would. */
async function openConnection(port: number): Promise<RawConnection> {
  const socket = connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve).once('error', reject);
  });
  const received = new Promise<string>((resolve, reject) => {
    let text = '';
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    socket.on('close', () => {
      resolve(text);
    });
    socket.on('error', reject);
  });
  return {
    write: (bytes) => {
      socket.write(bytes);
    },
    received,
  };
}

function anIdGenerator() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  return createSeededIdGenerator(clock, createSeededRandom(3));
}

/** Adds a write route that answers `{}`, for tests of what happens before a handler runs. */
function aWriteRoute(
  server: FastifyInstance,
  url: string,
  options: { readonly bodyLimit?: number; readonly body?: z.ZodType } = {},
): void {
  writeRoute(server, exampleWriteDeps(anExampleContext(anIdGenerator())), {
    method: 'POST',
    url,
    summary: 'A test write',
    response: {},
    ...options,
    handler: () => Promise.resolve({ status: 200, body: {} }),
  });
}

/** The header every write request needs to reach body parsing. */
const withKey = { 'idempotency-key': '"example-key"' };

describe('server', () => {
  describe('GET /healthz', () => {
    it('reports that the process is up', async () => {
      const response = await (await aServer()).inject({ method: 'GET', url: '/healthz' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ok' });
    });

    it('does not depend on the database', async () => {
      const server = await aServer({
        checkDatabase: () => Promise.reject(new Error('down')),
        auth: unavailableAuthDeps(),
        feed: unavailableFeedDeps(),
        projects: unavailableProjectDeps(),
        runners: unavailableRunnerDeps(),
        stageJobs: unavailableStageJobDeps(),
        tickets: unavailableTicketDeps(),
      });
      const response = await server.inject({ method: 'GET', url: '/healthz' });
      expect(response.statusCode).toBe(200);
    });
  });

  describe('GET /readyz', () => {
    it('is ready when the database answers', async () => {
      const response = await (await aServer()).inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ok' });
    });

    it('passes the check a signal with a timeout', async () => {
      let received: AbortSignal | undefined;
      const server = await aServer({
        checkDatabase: (signal) => {
          received = signal;
          return Promise.resolve();
        },
      });
      await server.inject({ method: 'GET', url: '/readyz' });
      expect(received).toBeInstanceOf(AbortSignal);
      expect(received?.aborted).toBe(false);
    });

    it('answers 503 with a problem when the database is unreachable, and logs why', async () => {
      const logs = aLogCollector();
      const server = await aServer(
        {
          checkDatabase: () => Promise.reject(new Error('connection refused')),
          auth: unavailableAuthDeps(),
          feed: unavailableFeedDeps(),
          projects: unavailableProjectDeps(),
          runners: unavailableRunnerDeps(),
          stageJobs: unavailableStageJobDeps(),
          tickets: unavailableTicketDeps(),
        },
        logs.stream,
      );
      const response = await server.inject({
        method: 'GET',
        url: '/readyz',
        headers: { 'x-request-id': 'ready-check-1' },
      });
      expect(response.statusCode).toBe(503);
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(response.json()).toEqual({
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
        detail: 'The database is not reachable.',
        instance: '/readyz',
        request_id: 'ready-check-1',
      });
      expect(logs.lines).toContainEqual(
        expect.objectContaining({ msg: 'database is not reachable', request_id: 'ready-check-1' }),
      );
    });
  });

  describe('GET /openapi.json', () => {
    it('serves an OpenAPI 3.1 description generated from the route schemas', async () => {
      const response = await (await aServer()).inject({ method: 'GET', url: '/openapi.json' });
      expect(response.statusCode).toBe(200);
      const document = response.json<{ openapi: string; paths: Record<string, unknown> }>();
      expect(document.openapi).toBe('3.1.0');
      expect(Object.keys(document.paths).sort()).toEqual([
        '/healthz',
        '/readyz',
        '/v1/auth/sign-in',
        '/v1/auth/sign-in/options',
        '/v1/auth/sign-out',
        '/v1/auth/sign-up',
        '/v1/auth/sign-up/invite',
        '/v1/auth/sign-up/options',
        '/v1/invite/accept',
        '/v1/invite/lookup',
        '/v1/me',
        '/v1/me/passkeys',
        '/v1/me/passkeys/options',
        '/v1/me/passkeys/{passkey_id}',
        '/v1/orgs/{org_id}/agent-profile',
        '/v1/orgs/{org_id}/events/stream',
        '/v1/orgs/{org_id}/former-members',
        '/v1/orgs/{org_id}/invites',
        '/v1/orgs/{org_id}/invites/{invite_id}',
        '/v1/orgs/{org_id}/members',
        '/v1/orgs/{org_id}/members/{user_id}',
        '/v1/orgs/{org_id}/members/{user_id}/role',
        '/v1/orgs/{org_id}/projects',
        '/v1/orgs/{org_id}/projects/{project_id}/briefs',
        '/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}',
        '/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/approve',
        '/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/reject',
        '/v1/orgs/{org_id}/projects/{project_id}/bundle',
        '/v1/orgs/{org_id}/projects/{project_id}/imports/bundle',
        '/v1/orgs/{org_id}/projects/{project_id}/imports/url',
        '/v1/orgs/{org_id}/projects/{project_id}/summary',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/blockers/{blocker_id}',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/events',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/labels/{label}',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/ready',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/review',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/approve',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/diff',
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/request-changes',
        '/v1/orgs/{org_id}/runner-pairings',
        '/v1/orgs/{org_id}/runner-pairings/{pairing_id}/approve',
        '/v1/orgs/{org_id}/runner-pairings/{pairing_id}/claim',
        '/v1/orgs/{org_id}/runners',
        '/v1/orgs/{org_id}/runners/me',
        '/v1/orgs/{org_id}/runners/{runner_id}',
        '/v1/orgs/{org_id}/runs/{run_id}',
        '/v1/orgs/{org_id}/runs/{run_id}/bundle',
        '/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress',
        '/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress/stream',
        '/v1/orgs/{org_id}/stage-jobs/claim',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/branch',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/brief',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/capability-token',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/complete',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/progress',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/release',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/renew',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/repository',
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/ticket',
        '/v1/seeds',
      ]);
      expect(document.paths['/healthz']).toMatchObject({
        get: {
          responses: { 200: { content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      });
    });

    it('declares every error response as application/problem+json with one shared schema', async () => {
      const response = await (await aServer()).inject({ method: 'GET', url: '/openapi.json' });
      const document = response.json<{
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
        components: { schemas: Record<string, unknown> };
      }>();
      expect(Object.keys(document.components.schemas)).toEqual(['Problem', 'Ticket']);
      expect(document.components.schemas['Problem']).toMatchObject({
        type: 'object',
        required: ['type', 'title', 'status', 'detail', 'request_id'],
      });
      const problem = {
        content: {
          'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
        },
      };
      for (const operation of Object.values(document.paths).flatMap((path) =>
        Object.values(path),
      )) {
        const errorStatuses = Object.keys(operation.responses).filter(
          (status) => !status.startsWith('2'),
        );
        expect(errorStatuses).toEqual(expect.arrayContaining(['4XX', '5XX']));
        for (const status of errorStatuses) {
          expect(operation.responses[status]).toMatchObject(problem);
        }
      }
      expect(document.paths['/readyz']?.['get']?.responses['503']).toMatchObject(problem);
    });
  });

  describe("Fastify's own error responses", () => {
    const problemType = /^application\/problem\+json/;

    it('answers an unsupported content type with a 415 problem', async () => {
      const server = await aServer();
      aWriteRoute(server, '/test/body');
      const response = await server.inject({
        method: 'POST',
        url: '/test/body',
        headers: { ...withKey, 'content-type': 'text/csv', 'x-request-id': 'csv-request' },
        payload: 'a,b',
      });
      expect(response.statusCode).toBe(415);
      expect(response.headers['content-type']).toMatch(problemType);
      expect(response.json()).toMatchObject({
        type: 'about:blank',
        status: 415,
        instance: '/test/body',
        request_id: 'csv-request',
      });
    });

    it('answers a body that is too large with a 413 problem', async () => {
      const server = await aServer();
      aWriteRoute(server, '/test/body', { bodyLimit: 10 });
      const response = await server.inject({
        method: 'POST',
        url: '/test/body',
        headers: { ...withKey, 'content-type': 'application/json' },
        payload: JSON.stringify({ title: 'longer than ten bytes' }),
      });
      expect(response.statusCode).toBe(413);
      expect(response.headers['content-type']).toMatch(problemType);
      expect(response.json()).toMatchObject({ type: 'about:blank', status: 413 });
    });

    it('answers a URL that cannot be decoded with a 400 problem', async () => {
      const server = await aServer();
      server.get('/test/items/:id', () => ({}));
      const response = await server.inject({ method: 'GET', url: '/test/items/%E0%A4%A' });
      expect(response.statusCode).toBe(400);
      expect(response.headers['content-type']).toMatch(problemType);
      expect(response.json()).toMatchObject({ type: 'about:blank', status: 400 });
    });

    it('answers requests that arrive while shutting down with a 503 problem', async () => {
      const server = await aServer();
      let releaseSlow = (): void => undefined;
      const slowStarted = Promise.withResolvers<undefined>();
      server.get('/test/slow', async () => {
        slowStarted.resolve(undefined);
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        return { done: true };
      });
      const shutdownBegan = Promise.withResolvers<undefined>();
      // Runs after the server's own preClose hook, so the server now counts as shutting down.
      server.addHook('preClose', (done) => {
        shutdownBegan.resolve(undefined);
        done();
      });
      // The late request's 503 is ready: let the request in flight finish, so the drain ends.
      server.addHook('onSend', (request, _reply, payload, done) => {
        if (request.url === '/healthz') {
          releaseSlow();
        }
        done(null, payload);
      });
      const connection = await openConnection(await listenOnAnyPort(server));
      connection.write('GET /test/slow HTTP/1.1\r\nHost: localhost\r\n\r\n');
      await slowStarted.promise;
      const closed = server.close();
      await shutdownBegan.promise;
      // A second request on the same keep-alive connection, while the first is still in flight.
      connection.write(
        'GET /healthz HTTP/1.1\r\nHost: localhost\r\nX-Request-Id: late-request\r\n\r\n',
      );
      const raw = await connection.received;
      await closed;
      expect(raw).toMatch(/^HTTP\/1\.1 200 OK/);
      const late = raw.slice(raw.lastIndexOf('HTTP/1.1 '));
      const [head = '', body = ''] = late.split('\r\n\r\n');
      expect(head).toMatch(/^HTTP\/1\.1 503 Service Unavailable/);
      expect(head).toMatch(/content-type: application\/problem\+json/i);
      expect(head).toMatch(/connection: close/i);
      expect(JSON.parse(body)).toEqual({
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
        detail: 'The server is shutting down.',
        instance: '/healthz',
        request_id: 'late-request',
      });
    });
    it('answers a request Node.js cannot parse with a 400 problem', async () => {
      const server = await aServer();
      const connection = await openConnection(await listenOnAnyPort(server));
      connection.write('NOT HTTP AT ALL\r\n\r\n');
      const raw = await connection.received;
      const [head = '', body = ''] = raw.split('\r\n\r\n');
      expect(head).toMatch(/^HTTP\/1\.1 400 Bad Request/);
      expect(head).toMatch(/content-type: application\/problem\+json/i);
      expect(JSON.parse(body)).toMatchObject({
        type: 'about:blank',
        title: 'Bad Request',
        status: 400,
        detail: 'The request could not be read.',
      });
      expect(head).toMatch(/x-request-id: [0-9a-f-]{36}/i);
    });
  });

  describe('request IDs', () => {
    it('generates a UUID and returns it in x-request-id', async () => {
      const response = await (await aServer()).inject({ method: 'GET', url: '/healthz' });
      expect(response.headers['x-request-id']).toMatch(uuidPattern);
    });

    it('keeps a safe incoming x-request-id', async () => {
      const response = await (
        await aServer()
      ).inject({
        method: 'GET',
        url: '/healthz',
        headers: { 'x-request-id': 'client-abc.123' },
      });
      expect(response.headers['x-request-id']).toBe('client-abc.123');
    });

    it('replaces an unsafe incoming x-request-id', async () => {
      const response = await (
        await aServer()
      ).inject({
        method: 'GET',
        url: '/healthz',
        headers: { 'x-request-id': 'bad id\nwith a newline' },
      });
      expect(response.headers['x-request-id']).toMatch(uuidPattern);
    });

    it('writes structured JSON logs that carry the request ID', async () => {
      const logs = aLogCollector();
      const server = await aServer({}, logs.stream);
      await server.inject({
        method: 'GET',
        url: '/healthz',
        headers: { 'x-request-id': 'logged-request' },
      });
      const requestLines = logs.lines.filter((line) => line['request_id'] === 'logged-request');
      expect(requestLines.map((line) => line['msg'])).toEqual([
        'incoming request',
        'request completed',
      ]);
      expect(requestLines[0]).toMatchObject({
        level: 30,
        req: { method: 'GET', path: '/healthz' },
      });
    });

    it('logs only the method and path of a request, and only the status of its response', async () => {
      const logs = aLogCollector();
      const server = await aServer({}, logs.stream);
      await server.inject({
        method: 'GET',
        url: '/healthz?token=example-token#fragment',
        remoteAddress: '192.0.2.10',
        headers: {
          'x-request-id': 'private-request',
          'user-agent': 'example-agent/1.0',
          'x-forwarded-for': '198.51.100.7',
        },
      });
      const requestLines = logs.lines.filter((line) => line['request_id'] === 'private-request');
      expect(requestLines.map((line) => line['msg'])).toEqual([
        'incoming request',
        'request completed',
      ]);
      expect(requestLines[0]?.['req']).toEqual({ method: 'GET', path: '/healthz' });
      expect(requestLines[1]?.['res']).toEqual({ statusCode: 200 });
      const logged = JSON.stringify(requestLines);
      for (const secret of [
        'example-token',
        'fragment',
        'example-agent',
        '192.0.2.10',
        '198.51.100.7',
      ]) {
        expect(logged).not.toContain(secret);
      }
      expect(logged).not.toMatch(/remoteAddress|remotePort|"host"|"url"/);
    });

    it('never logs authorization or cookie headers', async () => {
      const logs = aLogCollector();
      const server = await aServer({}, logs.stream);
      await server.inject({
        method: 'GET',
        url: '/healthz',
        headers: { authorization: 'Bearer example-token', cookie: 'session=example-session' },
      });
      const logged = JSON.stringify(logs.lines);
      expect(logged).not.toContain('example-token');
      expect(logged).not.toContain('example-session');
    });
  });

  describe('problem responses', () => {
    const ids = anIdGenerator();
    const ticketId = TicketId.generate(ids);
    const blockerId = TicketId.generate(ids);

    const cases: readonly (readonly [KnownDomainError, number])[] = [
      [
        {
          code: 'InvalidTransition',
          message: 'Cannot approve a ticket that is Draft.',
          ticketId: ticketId,
          from: 'Draft',
          transition: 'approve',
        } satisfies InvalidTransition,
        409,
      ],
      [
        {
          code: 'BlockersNotDone',
          message: 'Blockers are not done.',
          ticketId: ticketId,
          blockerIds: [blockerId],
        } satisfies BlockersNotDone,
        409,
      ],
      [
        {
          code: 'CycleDetected',
          message: 'That would create a cycle.',
          cycle: [ticketId, blockerId, ticketId],
        } satisfies CycleDetected,
        409,
      ],
      [{ code: 'SelfDependency', message: 'Self.', ticketId: ticketId }, 422],
      [{ code: 'InvalidTicketDescription', message: 'Too long.' }, 422],
      [{ code: 'UnknownLane', message: 'No such lane.' }, 422],
      [{ code: 'BlockReasonRequired', message: 'Reason.', ticketId: ticketId }, 422],
      [{ code: 'InvalidId', message: 'Not a valid TicketId.', idKind: 'TicketId' }, 400],
    ];

    it.each(cases)('maps %o to status %i', async (error, status) => {
      const server = await aServer();
      server.get('/test/failure', (request, reply) => sendResult(request, reply, err(error)));
      const response = await server.inject({
        method: 'GET',
        url: '/test/failure?with=query',
        headers: { 'x-request-id': 'problem-request' },
      });
      expect(response.statusCode).toBe(status);
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
      const { code, message, ...fields } = error;
      const body = response.json<Record<string, unknown>>();
      // Every field of the domain error beyond its code and message is an extension member.
      for (const [field, value] of Object.entries(fields)) {
        expect(body[field]).toEqual(value);
      }
      expect(body).toMatchObject({
        type: `urn:crewboard:problem:${code}`,
        status,
        detail: message,
        instance: '/test/failure',
        request_id: 'problem-request',
        code,
      });
    });

    it('titles a domain problem from its code', async () => {
      const server = await aServer();
      server.get('/test/failure', (request, reply) =>
        sendResult(
          request,
          reply,
          err({ code: 'BlockReasonRequired', message: 'Reason.', ticketId: ticketId }),
        ),
      );
      const response = await server.inject({ method: 'GET', url: '/test/failure' });
      expect(response.json()).toMatchObject({ title: 'Block reason required' });
    });

    it('sends the value of a success with the given status', async () => {
      const server = await aServer();
      server.get('/test/success', (request, reply) =>
        sendResult(request, reply, ok({ id: 'new' }), 201),
      );
      const response = await server.inject({ method: 'GET', url: '/test/success' });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({ id: 'new' });
    });

    it('answers an unknown route with a 404 problem', async () => {
      const response = await (
        await aServer()
      ).inject({
        method: 'GET',
        url: '/nowhere',
        headers: { 'x-request-id': 'lost' },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: 'No route matches this method and path.',
        instance: '/nowhere',
        request_id: 'lost',
      });
    });

    it('answers a request that fails its schema with a 400 problem listing the issues', async () => {
      const server = await aServer();
      aWriteRoute(server, '/test/validated', { body: z.object({ title: z.string().min(1) }) });
      const response = await server.inject({
        method: 'POST',
        url: '/test/validated',
        headers: withKey,
        payload: { title: '' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        type: 'about:blank',
        title: 'Bad Request',
        status: 400,
        detail: 'The request does not match the schema.',
        instance: '/test/validated',
        errors: [{ path: '/title' }],
      });
    });

    it('answers malformed JSON with a 400 problem', async () => {
      const server = await aServer();
      aWriteRoute(server, '/test/json');
      const response = await server.inject({
        method: 'POST',
        url: '/test/json',
        headers: { ...withKey, 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ type: 'about:blank', status: 400 });
    });

    it('answers an unexpected error with a 500 problem that reveals nothing, and logs it once', async () => {
      const logs = aLogCollector();
      const server = await aServer({}, logs.stream);
      server.get('/test/bug', () => {
        throw new Error('secret internal detail');
      });
      const response = await server.inject({
        method: 'GET',
        url: '/test/bug',
        headers: { 'x-request-id': 'bug-request' },
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
        detail: 'An unexpected error occurred.',
        instance: '/test/bug',
        request_id: 'bug-request',
      });
      expect(response.body).not.toContain('secret internal detail');
      const errorLines = logs.lines.filter((line) => line['msg'] === 'unhandled error');
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toMatchObject({ request_id: 'bug-request', level: 50 });
    });
  });
});
