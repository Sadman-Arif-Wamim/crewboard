import { generateKeyPairSync } from 'node:crypto';
import {
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createPool,
  createRunnerRegistry,
  createStageJobReader,
  pairingCodes,
  progressStoreIn,
  runnerStoreIn,
  stageJobStoreIn,
  readJobTraceparent,
  type DatabasePool,
} from '@crewboard/db';
import { aQueuedStageJob } from '@crewboard/db/testing';
import { eventCatalogue, parseCapabilityLifetime, parseLeaseDuration } from '@crewboard/domain';
import { ProjectId, TicketId, type OrgId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { createManualClock } from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import { createCapabilityTokens } from '../auth/capability-tokens.ts';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { createRateLimiter } from '../http/rate-limit.ts';
import { buildServer } from '../server.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';

// Runs against the migrated Compose stack, like projects.int.test.ts: people sign up for real, and
// pairing requests, runners and their events are Postgres's own. The routes' clock is a manual
// one, so a test can let a request expire; the superuser pool only reads what was written.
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
const clock = createManualClock({ startEpochMs: Date.now() });
const origin = 'http://localhost:5173';

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;

function leaseDurationMs() {
  const duration = parseLeaseDuration(30_000);
  if (!duration.ok) {
    throw new Error(duration.error.message);
  }
  return duration.value;
}

function capabilityLifetimeMs() {
  const lifetime = parseCapabilityLifetime(3_600_000);
  if (!lifetime.ok) {
    throw new Error(lifetime.error.message);
  }
  return lifetime.value;
}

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
        clock,
        random: systemRandom,
        identityStore: identityStore(),
        idempotentWrites: createIdempotentWrites({ pool: app, clock: systemClock }),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: {
        registry: createRunnerRegistry({ pool: app, eventStore }),
        runnerStoreIn: (transaction) => runnerStoreIn(transaction, eventStore),
        codes: pairingCodes,
        pairingLimiter: createRateLimiter({
          clock,
          limit: 1_000,
          windowMs: 600_000,
          maxClients: 10,
        }),
      },
      stageJobs: {
        ...unavailableStageJobDeps(),
        jobTraceparentIn: readJobTraceparent,
        stageJobStoreIn: (transaction) => stageJobStoreIn(transaction, eventStore),
        leaseDurationMs: leaseDurationMs(),
        stageJobReader: createStageJobReader({ pool: app }),
        // Building bundles is tested with real git in repositories/bundles.int.test.ts.
        bundler: { build: () => Promise.reject(new Error('No bundles in this test.')) },
        progressStoreIn,
        branches: {
          tipOf: () => Promise.reject(new Error('No run branches in this test.')),
          importBundle: () => Promise.reject(new Error('No run branches in this test.')),
        },
        // Made anew on every run: no key is ever committed, not even a fake one.
        capabilityTokens: createCapabilityTokens({
          privateKey: generateKeyPairSync('ed25519').privateKey,
          clock,
        }),
        capabilityLifetimeMs: capabilityLifetimeMs(),
        maxBranchBytes: 1024 * 1024,
        tempDir: tmpdir(),
      },
      tickets: unavailableTicketDeps(),
    },
  );
});

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

interface Pairing {
  readonly pairing_id: string;
  readonly code: string;
  readonly poll_secret: string;
}

async function askToPair(orgId: OrgId): Promise<Pairing> {
  const response = await server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/runner-pairings`,
    payload: { name: 'build-box' },
  });
  expect(response.statusCode).toBe(201);
  return response.json<Pairing>();
}

function approve(orgId: OrgId, cookie: string, pairing: Pairing, code = pairing.code) {
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/runner-pairings/${pairing.pairing_id}/approve`,
    headers: {
      origin,
      cookie: `${sessionCookieName}=${cookie}`,
      'idempotency-key': `"example-${crypto.randomUUID()}"`,
    },
    payload: { code },
  });
}

function claim(orgId: OrgId, pairing: Pairing) {
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/runner-pairings/${pairing.pairing_id}/claim`,
    headers: { authorization: `Bearer ${pairing.poll_secret}` },
  });
}

function whoAmI(orgId: OrgId, credential: string) {
  return server.inject({
    method: 'GET',
    url: `/v1/orgs/${orgId}/runners/me`,
    headers: { authorization: `Bearer ${credential}` },
  });
}

/** The events written for the organization after sign-up's, by type. */
async function eventTypes(orgId: OrgId): Promise<readonly string[]> {
  const result = await superuser.query<{ type: string }>(
    'SELECT type FROM events WHERE org_id = $1 ORDER BY seq OFFSET 2',
    [orgId],
  );
  return result.rows.map((row) => row.type);
}

describe('pairing runners against real Postgres', { timeout: 60_000 }, () => {
  it('pairs a runner once a member approves its code, then revokes it', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const pairing = await askToPair(alice.orgId);
    expect((await claim(alice.orgId, pairing)).statusCode).toBe(202);

    expect((await approve(alice.orgId, alice.cookie, pairing)).statusCode).toBe(200);
    const claimed = await claim(alice.orgId, pairing);
    expect(claimed.statusCode).toBe(200);
    const { runner_id: runnerId, credential } = claimed.json<{
      runner_id: string;
      credential: string;
    }>();
    expect((await whoAmI(alice.orgId, credential)).json()).toEqual({
      id: runnerId,
      name: 'build-box',
    });

    const revoked = await server.inject({
      method: 'DELETE',
      url: `/v1/orgs/${alice.orgId}/runners/${runnerId}`,
      headers: {
        origin,
        cookie: `${sessionCookieName}=${alice.cookie}`,
        'idempotency-key': `"example-${crypto.randomUUID()}"`,
      },
    });
    expect(revoked.statusCode).toBe(204);
    expect((await whoAmI(alice.orgId, credential)).statusCode).toBe(401);
    expect(await eventTypes(alice.orgId)).toEqual(['runner.paired', 'runner.revoked']);
  });

  it('refuses a request that expired, to approve and to claim', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const pairing = await askToPair(alice.orgId);
    clock.advanceMs(600_000);
    expect((await approve(alice.orgId, alice.cookie, pairing)).json()).toMatchObject({
      status: 410,
      code: 'PairingExpired',
    });
    expect((await claim(alice.orgId, pairing)).json()).toMatchObject({
      status: 410,
      code: 'PairingExpired',
    });
    expect(await eventTypes(alice.orgId)).toEqual([]);
  });

  it('refuses a code used already, on its own request and on another', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const first = await askToPair(alice.orgId);
    await approve(alice.orgId, alice.cookie, first);
    expect((await claim(alice.orgId, first)).statusCode).toBe(200);

    expect((await approve(alice.orgId, alice.cookie, first)).json()).toMatchObject({
      status: 409,
      code: 'PairingAlreadyClaimed',
    });
    expect((await claim(alice.orgId, first)).json()).toMatchObject({
      status: 409,
      code: 'PairingAlreadyClaimed',
    });
    const second = await askToPair(alice.orgId);
    expect((await approve(alice.orgId, alice.cookie, second, first.code)).json()).toMatchObject({
      status: 422,
      code: 'PairingCodeMismatch',
    });
    expect(await eventTypes(alice.orgId)).toEqual(['runner.paired']);
  });

  it('gives a credential to only one of two claims at once', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const pairing = await askToPair(alice.orgId);
    await approve(alice.orgId, alice.cookie, pairing);
    const answers = await Promise.all([claim(alice.orgId, pairing), claim(alice.orgId, pairing)]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
    expect(await eventTypes(alice.orgId)).toEqual(['runner.paired']);
  });

  it('keeps each organization’s requests and runners to itself', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const bob = await aSignedUpPerson(identityStore());
    const pairing = await askToPair(alice.orgId);
    expect((await approve(bob.orgId, bob.cookie, pairing)).json()).toMatchObject({
      status: 404,
      code: 'PairingNotFound',
    });
    await approve(alice.orgId, alice.cookie, pairing);
    const { credential } = (await claim(alice.orgId, pairing)).json<{ credential: string }>();
    expect((await whoAmI(bob.orgId, credential)).statusCode).toBe(401);
  });
});

describe('a runner working on a stage job against real Postgres', { timeout: 60_000 }, () => {
  /** A paired runner of a new organization, and a job of its ticket queued for it. */
  async function aRunnerWithAJob() {
    const alice = await aSignedUpPerson(identityStore());
    const pairing = await askToPair(alice.orgId);
    expect((await approve(alice.orgId, alice.cookie, pairing)).statusCode).toBe(200);
    const { credential } = (await claim(alice.orgId, pairing)).json<{ credential: string }>();
    const [projectId, ticketId] = [
      ProjectId.generate(systemIdGenerator),
      TicketId.generate(systemIdGenerator),
    ];
    await superuser.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
      projectId,
      alice.orgId,
      'EXAMPLE',
      'Example Project',
    ]);
    await superuser.query(
      `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
       VALUES ($1, $2, $3, 'Add a health endpoint', '', 'backend', now())`,
      [ticketId, alice.orgId, projectId],
    );
    // A second attempt starts above the first attempt's last token.
    const jobId = await aQueuedStageJob(superuser, systemIdGenerator, {
      orgId: alice.orgId,
      projectId,
      ticketId,
      queuedAtEpochMs: clock.nowEpochMs(),
      attempt: 2,
      fencingToken: 4,
    });
    return { alice, credential, projectId, ticketId, jobId };
  }

  function runnerWrite(orgId: OrgId, credential: string, path: string, payload?: object) {
    return server.inject({
      method: 'POST',
      url: `/v1/orgs/${orgId}/stage-jobs/${path}`,
      headers: {
        authorization: `Bearer ${credential}`,
        'idempotency-key': `"example-${crypto.randomUUID()}"`,
      },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  it('claims the job, shows the runner working on it, and completes it', async () => {
    const { alice, credential, projectId, ticketId, jobId } = await aRunnerWithAJob();

    const claimed = await runnerWrite(alice.orgId, credential, 'claim');
    expect(claimed.json()).toMatchObject({
      job: { id: jobId, ticket_id: ticketId, stage: 'build', attempt: 2 },
      lease: { fencing_token: 5, lease_duration_ms: 30_000 },
    });
    const listed = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${alice.orgId}/runners`,
      headers: { cookie: `${sessionCookieName}=${alice.cookie}` },
    });
    expect(listed.json()).toMatchObject({
      items: [
        {
          status: 'working',
          current_job: {
            id: jobId,
            project_id: projectId,
            ticket_id: ticketId,
            ticket_title: 'Add a health endpoint',
            stage: 'build',
          },
        },
      ],
    });

    expect(
      (await runnerWrite(alice.orgId, credential, `${jobId}/renew`, { fencing_token: 4 })).json(),
    ).toMatchObject({ status: 409, code: 'StaleLease' });
    // A failure before any change needs no pushed branch: only a reason and a message.
    const completed = await runnerWrite(alice.orgId, credential, `${jobId}/complete`, {
      fencing_token: 5,
      outcome: 'failed',
      reason: 'agent_failed',
      message: 'The agent stopped.',
      change: null,
      test: null,
    });
    expect(completed.statusCode).toBe(204);
    expect(await eventTypes(alice.orgId)).toEqual([
      'runner.paired',
      'stage_job.claimed',
      'stage_job.completed',
    ]);
    expect((await runnerWrite(alice.orgId, credential, 'claim')).statusCode).toBe(204);
  });

  it('hands out the run’s capability token without storing it in any table', async () => {
    const { alice, credential, jobId } = await aRunnerWithAJob();
    expect((await runnerWrite(alice.orgId, credential, 'claim')).statusCode).toBe(200);
    const response = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${alice.orgId}/stage-jobs/${jobId}/capability-token`,
      headers: { authorization: `Bearer ${credential}`, 'crewboard-fencing-token': '5' },
    });
    expect(response.statusCode).toBe(200);
    const { token } = response.json<{ token: string }>();
    const released = await runnerWrite(alice.orgId, credential, `${jobId}/release`, {
      fencing_token: 5,
      reason: 'shutdown',
    });
    expect(released.statusCode).toBe(204);

    // Every table with an organization, so one added later is searched too.
    const tables = await superuser.query<{ name: string }>(
      `SELECT format('%I.%I', table_schema, table_name) AS name
       FROM information_schema.columns
       JOIN information_schema.tables USING (table_schema, table_name)
       WHERE column_name = 'org_id' AND table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const names = tables.rows.map((row) => row.name);
    expect(names).toEqual(
      expect.arrayContaining(['public.idempotency_records', 'public.stage_jobs', 'public.events']),
    );
    const [, claims = '', signature = ''] = token.split('.');
    expect(signature).not.toBe('');
    for (const name of names) {
      const rows = await superuser.query<{ row: string }>(
        `SELECT t::text AS row FROM ${name} AS t WHERE org_id = $1`,
        [alice.orgId],
      );
      const stored = rows.rows.map((row) => row.row).join('\n');
      expect(stored).not.toContain(claims);
      expect(stored).not.toContain(signature);
    }
  });
});
