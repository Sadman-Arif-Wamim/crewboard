import {
  createEventStore,
  createIdempotentWrites,
  createPool,
  type DatabasePool,
} from '@crewboard/db';
import { eventType } from '@crewboard/domain';
import { OrgId, RunId, err, ok, type Principal } from '@crewboard/kernel';
import { systemClock, systemIdGenerator } from '@crewboard/kernel/system';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { writeRoute } from './http/idempotency.ts';
import type { RequestContext } from './http/request-context.ts';
import { buildServer } from './server.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './auth/unavailable.ts';

// Runs against the migrated Compose stack, like server.int.test.ts. The application pool is
// crewboard_app; the superuser pool only seeds organizations and counts what was written.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

const events = createEventStore({
  clock: systemClock,
  ids: systemIdGenerator,
  catalogue: { 'example.recorded': eventType(z.unknown()) },
});

let app: DatabasePool;
let superuser: DatabasePool;

beforeAll(() => {
  const pool = (connectionString: string): DatabasePool =>
    createPool({
      connectionString,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
  app = pool(databaseUrl);
  superuser = pool(superuserUrl);
});

afterAll(async () => {
  await Promise.all([app.end(), superuser.end()]);
});

async function anOrganization(): Promise<OrgId> {
  const orgId = OrgId.generate(systemIdGenerator);
  await superuser.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [
    orgId,
    'Example Org',
  ]);
  return orgId;
}

async function eventCount(orgId: OrgId): Promise<number> {
  const result = await superuser.query<{ count: string }>(
    'SELECT count(*) FROM events WHERE org_id = $1',
    [orgId],
  );
  return Number(result.rows[0]?.count);
}

const anAgent = (): Principal => ({ kind: 'agent', runId: RunId.generate(systemIdGenerator) });

/**
 * A server with one test write endpoint that appends an event, acting for the caller named by
 * the `x-test-caller` header. `beforeWrite` lets a test hold a request inside its transaction.
 */
async function aServer(
  callers: Readonly<Record<string, RequestContext>>,
  beforeWrite: () => Promise<void> = () => Promise.resolve(),
): Promise<FastifyInstance> {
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
  writeRoute(
    server,
    {
      requestContextOf: (request) => {
        const caller = callers[String(request.headers['x-test-caller'])];
        return Promise.resolve(
          caller === undefined
            ? err({ code: 'Unauthenticated' as const, message: 'Unknown test caller.' })
            : ok({ ...caller, role: 'admin' as const }),
        );
      },
      idempotentWrites: createIdempotentWrites({ pool: app, clock: systemClock }),
    },
    {
      method: 'POST',
      url: '/test/tickets',
      summary: 'Appends an event, as a create endpoint would',
      body: z.object({ title: z.string().min(1) }),
      response: { 201: z.object({ seq: z.number().int(), title: z.string() }) },
      handler: async ({ body, transaction }) => {
        await beforeWrite();
        const appended = await events.append(transaction, {
          type: 'example.recorded',
          version: 1,
          actor: { kind: 'system', component: 'test' },
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          payload: {},
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
        return {
          status: 201,
          headers: { location: `/test/tickets/${appended.value.id}` },
          body: { seq: appended.value.seq, title: body.title },
        };
      },
    },
  );
  return server;
}

function post(server: FastifyInstance, caller: string, key: string, title: string) {
  return server.inject({
    method: 'POST',
    url: '/test/tickets',
    headers: { 'idempotency-key': `"${key}"`, 'x-test-caller': caller },
    payload: { title },
  });
}

describe('idempotent writes against real Postgres', () => {
  it('replays the stored response, with its Location, and writes once', async () => {
    const orgId = await anOrganization();
    const server = await aServer({ agent: { orgId, principal: anAgent() } });
    try {
      const first = await post(server, 'agent', 'replay-key', 'A');
      const second = await post(server, 'agent', 'replay-key', 'A');

      expect(first.statusCode).toBe(201);
      expect(first.headers['idempotent-replayed']).toBeUndefined();
      expect(second.statusCode).toBe(201);
      expect(second.json()).toEqual(first.json());
      expect(second.headers['location']).toBe(first.headers['location']);
      expect(second.headers['location']).toMatch(/^\/test\/tickets\//);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(await eventCount(orgId)).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('refuses the same key for a different request with 422, writing nothing more', async () => {
    const orgId = await anOrganization();
    const server = await aServer({ agent: { orgId, principal: anAgent() } });
    try {
      await post(server, 'agent', 'mismatch-key', 'A');
      const response = await post(server, 'agent', 'mismatch-key', 'B');

      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: 'IdempotencyKeyReused' });
      expect(await eventCount(orgId)).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('answers two concurrent requests with one key with one write and one 409', async () => {
    const orgId = await anOrganization();
    let entered = (): void => undefined;
    const firstInside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const server = await aServer({ agent: { orgId, principal: anAgent() } }, async () => {
      calls += 1;
      if (calls === 1) {
        entered();
        await released;
      }
    });
    try {
      const first = post(server, 'agent', 'concurrent-key', 'A');
      await firstInside;
      const second = await post(server, 'agent', 'concurrent-key', 'A');
      release();

      expect(second.statusCode).toBe(409);
      expect(second.json()).toMatchObject({ code: 'IdempotencyKeyInFlight' });
      expect((await first).statusCode).toBe(201);
      expect(calls).toBe(1);
      expect(await eventCount(orgId)).toBe(1);

      const retried = await post(server, 'agent', 'concurrent-key', 'A');
      expect(retried.headers['idempotent-replayed']).toBe('true');
    } finally {
      release();
      await server.close();
    }
  });

  it("never shows one agent another agent's response for the same key", async () => {
    const orgId = await anOrganization();
    const server = await aServer({
      first: { orgId, principal: anAgent() },
      second: { orgId, principal: anAgent() },
    });
    try {
      const first = await post(server, 'first', 'shared-key', 'A');
      const second = await post(server, 'second', 'shared-key', 'B');

      expect(first.json()).toMatchObject({ seq: 1, title: 'A' });
      expect(second.statusCode).toBe(201);
      expect(second.json()).toMatchObject({ seq: 2, title: 'B' });
      expect(second.headers['idempotent-replayed']).toBeUndefined();
      expect(await eventCount(orgId)).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('refuses a write without an Idempotency-Key, writing nothing', async () => {
    const orgId = await anOrganization();
    const server = await aServer({ agent: { orgId, principal: anAgent() } });
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/test/tickets',
        headers: { 'x-test-caller': 'agent' },
        payload: { title: 'A' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'IdempotencyKeyRequired' });
      expect(await eventCount(orgId)).toBe(0);
    } finally {
      await server.close();
    }
  });
});
