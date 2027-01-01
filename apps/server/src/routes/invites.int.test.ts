// A whole sign-up with an invite's link against real Postgres, then a search for the link's token in
// everything the database, the logs and the traces hold (ADR 0060).
import { Writable } from 'node:stream';
import {
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createInviteReader,
  createJoinGateway,
  createPool,
  inviteStoreIn,
  type DatabasePool,
} from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import { systemClock, systemIdGenerator } from '@crewboard/kernel/system';
import { startTelemetry, type Telemetry } from '@crewboard/telemetry';
import { createRecordingExporter, inSpan } from '@crewboard/telemetry/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { aLinkToken, spellingsOf } from '../test-support/invites.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';
import {
  aSoftwareAuthenticator,
  testOrigin,
  type CreationOptionsJson,
} from '../test-support/software-authenticator.ts';

// Runs against the migrated Compose stack, like server.int.test.ts. The superuser pool reads every
// table past row-level security.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

const eventStore = createEventStore({
  ...{ clock: systemClock, ids: systemIdGenerator, catalogue: eventCatalogue },
});
const recording = createRecordingExporter();
const logged: string[] = [];

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;
let telemetry: Telemetry;

const identityStore = () => createIdentityStore({ pool: app, eventStore, clock: systemClock });

beforeAll(async () => {
  telemetry = startTelemetry({
    serviceName: 'crewboard-server',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: recording.exporter,
  });
  const pool = (connectionString: string): DatabasePool =>
    createPool({
      connectionString,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
  app = pool(databaseUrl);
  superuser = pool(superuserUrl);
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logged.push(chunk.toString('utf8'));
      done();
    },
  });
  server = await buildServer(
    { logLevel: 'trace', requestTimeoutMs: 10_000, logStream },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        identityStore: identityStore(),
        idempotentWrites: createIdempotentWrites({ pool: app, clock: systemClock }),
        invites: {
          reader: createInviteReader({ pool: app }),
          storeIn: (transaction) => inviteStoreIn(transaction, eventStore),
          gateway: createJoinGateway({ pool: app, eventStore }),
        },
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
});

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  server.inject({ method: 'POST', url, headers: { origin: testOrigin, ...headers }, payload });

/** The tables with a row that, written as text, holds one of `texts`. */
async function tablesHolding(texts: readonly string[]): Promise<readonly string[]> {
  const tables = await superuser.query<{ name: string }>(
    `SELECT format('%I.%I', table_schema, table_name) AS name FROM information_schema.tables
     WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
     ORDER BY name`,
  );
  const holding: string[] = [];
  for (const { name } of tables.rows) {
    const found = await superuser.query(
      `SELECT 1 FROM ${name} AS stored
       WHERE EXISTS (SELECT FROM unnest($1::text[]) AS sought
                     WHERE strpos(stored::text, sought) > 0)
       LIMIT 1`,
      [texts],
    );
    if (found.rows.length > 0) {
      holding.push(name);
    }
  }
  return holding;
}

it('leaves the link’s token nowhere after a whole sign-up', { timeout: 60_000 }, async () => {
  const admin = await aSignedUpPerson(identityStore());
  const { token, tokenHash } = aLinkToken();
  await inSpan('a sign-up with an invite', async () => {
    const made = await post(
      `/v1/orgs/${admin.orgId}/invites`,
      { token_hash: tokenHash },
      {
        cookie: `${sessionCookieName}=${admin.cookie}`,
        'idempotency-key': `"example-${crypto.randomUUID()}"`,
      },
    );
    expect(made.statusCode).toBe(201);
    const found = await post('/v1/invite/lookup', { token });
    expect(found.json()).toMatchObject({ organization: { id: admin.orgId } });

    const begun = await post('/v1/auth/sign-up/options', { display_name: 'Example Guest' });
    const options = begun.json<{ challenge_id: string; public_key: CreationOptionsJson }>();
    const body = {
      challenge_id: options.challenge_id,
      credential: aSoftwareAuthenticator().create(options.public_key),
      token,
    };
    const joined = await post('/v1/auth/sign-up/invite', body);
    expect(joined.statusCode).toBe(201);
    expect(joined.json()).toMatchObject({ organization: { id: admin.orgId, role: 'member' } });
    // The answer was lost, and the browser sends it again.
    expect((await post('/v1/auth/sign-up/invite', body)).statusCode).toBe(409);
    expect((await post('/v1/invite/lookup', { token })).statusCode).toBe(404);
  });
  await telemetry.shutdown();

  // The same search finds the hash where it belongs, so it would find the token too.
  const hash = Buffer.from(tokenHash, 'base64url').toString('hex');
  expect(await tablesHolding([hash])).toEqual(['public.invites']);
  expect(await tablesHolding(spellingsOf(token))).toEqual([]);

  const spans = recording.spans().map(({ name, attributes, events, status }) => {
    return JSON.stringify({ name, attributes, events, status });
  });
  expect(spans.join('')).toContain('completeInvitedSignUp');
  expect(logged.join('')).toContain('/v1/auth/sign-up/invite');
  for (const spelling of spellingsOf(token)) {
    expect(spans.join('').includes(spelling)).toBe(false);
    expect(logged.join('').includes(spelling)).toBe(false);
  }
});
