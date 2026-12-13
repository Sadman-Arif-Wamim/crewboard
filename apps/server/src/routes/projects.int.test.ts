import {
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createPool,
  projectStoreIn,
  type DatabasePool,
} from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator } from '@crewboard/kernel/system';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import { unavailableAuthDeps, unavailableFeedDeps } from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';

// Runs against the migrated Compose stack, like server.int.test.ts: people sign up for real, so
// sessions, memberships, idempotency records and row-level security are Postgres's own. The
// superuser pool only counts what was written.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

const eventStore = createEventStore({
  clock: systemClock,
  ids: systemIdGenerator,
  catalogue: eventCatalogue,
});
const origin = 'http://localhost:5173';

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;

const identityStore = () => createIdentityStore({ pool: app, eventStore, clock: systemClock });

beforeAll(async () => {
  const pool = (connectionString: string): DatabasePool =>
    createPool({
      connectionString,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
  app = pool(databaseUrl);
  superuser = pool(superuserUrl);
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        identityStore: identityStore(),
        idempotentWrites: createIdempotentWrites({ pool: app, clock: systemClock }),
      },
      feed: unavailableFeedDeps(),
      projects: { projectStoreIn: (transaction) => projectStoreIn(transaction, eventStore) },
    },
  );
});

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

/** What was written for the organization, counted past row-level security. */
async function written(orgId: OrgId) {
  const count = async (table: string) => {
    const result = await superuser.query<{ count: string }>(
      `SELECT count(*) FROM ${table} WHERE org_id = $1`,
      [orgId],
    );
    return Number(result.rows[0]?.count);
  };
  return { projects: await count('projects'), events: await count('events') };
}

function createProject(
  orgId: string,
  cookie: string,
  key: string,
  payload: Record<string, unknown> = { name: 'Example Project', key: 'CREW' },
) {
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/projects`,
    headers: {
      origin,
      cookie: `${sessionCookieName}=${cookie}`,
      'idempotency-key': `"${key}"`,
    },
    payload,
  });
}

const aKey = () => `example-${crypto.randomUUID()}`;

describe('creating projects against real Postgres', { timeout: 60_000 }, () => {
  it('creates a project after sign-up wrote seq 1 and 2, and replays it under the same key', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const key = aKey();
    const first = await createProject(alice.orgId, alice.cookie, key);
    expect(first.statusCode).toBe(201);
    expect(first.headers['crewboard-event-seq']).toBe('3');

    const replay = await createProject(alice.orgId, alice.cookie, key);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.headers['crewboard-event-seq']).toBe('3');
    expect(replay.headers['location']).toBe(first.headers['location']);
    expect(replay.json()).toEqual(first.json());
    // Sign-up's two events and the project's one: the replay wrote nothing.
    expect(await written(alice.orgId)).toEqual({ projects: 1, events: 3 });
  });

  it('refuses a duplicate key, also under a new idempotency key, and writes nothing more', async () => {
    const alice = await aSignedUpPerson(identityStore());
    expect((await createProject(alice.orgId, alice.cookie, aKey())).statusCode).toBe(201);
    const duplicate = await createProject(alice.orgId, alice.cookie, aKey(), {
      name: 'Another Project',
      key: 'crew',
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ code: 'ProjectKeyTaken' });
    expect(await written(alice.orgId)).toEqual({ projects: 1, events: 3 });
  });

  it('gives exactly one of two concurrent creates of a key the project', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const responses = await Promise.all([
      createProject(alice.orgId, alice.cookie, aKey()),
      createProject(alice.orgId, alice.cookie, aKey()),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect(await written(alice.orgId)).toEqual({ projects: 1, events: 3 });
  });

  it("keeps each organization's projects and keys to itself", async () => {
    const alice = await aSignedUpPerson(identityStore());
    const bob = await aSignedUpPerson(identityStore());

    // Bob cannot create a project in Alice's organization.
    const intruding = await createProject(alice.orgId, bob.cookie, aKey());
    expect(intruding.statusCode).toBe(403);
    expect(await written(alice.orgId)).toEqual({ projects: 0, events: 2 });

    // Each organization may use the same key.
    expect((await createProject(alice.orgId, alice.cookie, aKey())).statusCode).toBe(201);
    expect((await createProject(bob.orgId, bob.cookie, aKey())).statusCode).toBe(201);
    expect(await written(alice.orgId)).toEqual({ projects: 1, events: 3 });
    expect(await written(bob.orgId)).toEqual({ projects: 1, events: 3 });
  });
});
