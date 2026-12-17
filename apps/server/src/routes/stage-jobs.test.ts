import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInMemoryRunners,
  createInMemoryStageJobs,
  createRecordingTracer,
  type InMemoryRunners,
  type InMemoryStageJobs,
} from '@crewboard/app/testing';
import {
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  parseRunnerName,
  type QueuedStageJob,
} from '@crewboard/domain';
import { OrgId, ProjectId, RunId, RunnerId, StageJobId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatRunnerCredential } from '../auth/runner-credentials.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { createRateLimiter } from '../http/rate-limit.ts';
import type { BundleBuild, BundleRequest, RepositoryBundler } from '../repositories/bundles.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(43);
const ids = createSeededIdGenerator(clock, random);
const traceId = '0af7651916cd43dd8448eb211c80319c';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

let keys = 0;
let runnerCount = 0;

const baseCommit = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));
const bundleBytes = 'example bundle bytes';

/** A bundler that answers what the test asks for, writing real files for built bundles. */
interface FakeBundles {
  readonly bundler: RepositoryBundler;
  /** What the next build answers; `built` unless set. */
  next: Exclude<BundleBuild['kind'], 'built'> | 'built';
  readonly requests: BundleRequest[];
  /** The folder built bundles are written to, which disposing them empties. */
  readonly folder: string;
}

async function aFakeBundler(): Promise<FakeBundles> {
  const folder = await mkdtemp(join(tmpdir(), 'crewboard-stage-jobs-test-'));
  let built = 0;
  const fake: FakeBundles = {
    next: 'built',
    requests: [],
    folder,
    bundler: {
      build: async (request) => {
        fake.requests.push(request);
        if (fake.next !== 'built') {
          return { kind: fake.next };
        }
        const path = join(folder, `${String((built += 1))}.bundle`);
        await writeFile(path, bundleBytes);
        return {
          kind: 'built',
          bundle: {
            path,
            sizeBytes: bundleBytes.length,
            dispose: () => rm(path, { force: true }),
          },
        };
      },
    },
  };
  return fake;
}

interface StageJobServer {
  readonly server: FastifyInstance;
  readonly runners: InMemoryRunners;
  readonly jobs: InMemoryStageJobs;
  readonly bundles: FakeBundles;
  readonly orgId: OrgId;
  /** Pairs a runner of `org`; answers the Authorization header its credential makes. */
  aRunner(org: OrgId, name: string): string;
  /** Queues a job of the organization, starting from fencing token 0. */
  aJob(): QueuedStageJob;
  /** A runner's write under the organization's stage jobs, with a new key unless given one. */
  runnerWrite(
    authorization: string,
    path: string,
    payload?: object,
    key?: string,
  ): Promise<LightMyRequestResponse>;
  /** A runner's GET of a job's repository, sending `fencingToken` unless it is undefined. */
  repositoryOf(
    authorization: string,
    jobId: string,
    fencingToken: number | string | undefined,
  ): Promise<LightMyRequestResponse>;
}

async function aStageJobServer(): Promise<StageJobServer> {
  const runners = createInMemoryRunners();
  const jobs = createInMemoryStageJobs();
  const bundles = await aFakeBundler();
  const orgId = OrgId.generate(ids);
  runners.addOrganization(orgId);
  const server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        clock,
        ids,
        random,
        idempotentWrites: inMemoryIdempotentWrites(),
        traceId: () => traceId,
        tracer: createRecordingTracer(),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: {
        registry: runners.registry,
        runnerStoreIn: (transaction) => runners.storeFor(transaction.orgId),
        codes: runners.codes,
        pairingLimiter: createRateLimiter({ clock, limit: 3, windowMs: 600_000, maxClients: 10 }),
      },
      stageJobs: {
        stageJobStoreIn: (transaction) => jobs.storeFor(transaction.orgId),
        leaseDurationMs: parsed(parseLeaseDuration(30_000)),
        stageJobReader: jobs.reader,
        bundler: bundles.bundler,
      },
      tickets: unavailableTicketDeps(),
    },
  );
  return {
    server,
    runners,
    jobs,
    bundles,
    orgId,
    aRunner: (org, name) => {
      // Each runner's credential differs from every other's in its first four bytes.
      const credential = new Uint8Array(32).fill(7);
      new DataView(credential.buffer).setUint32(0, (runnerCount += 1));
      runners.addRunner(
        {
          id: RunnerId.generate(ids),
          orgId: org,
          name: parsed(parseRunnerName(name)),
          approvedBy: UserId.generate(ids),
          pairedAtEpochMs: clock.nowEpochMs(),
          lastSeenAtEpochMs: clock.nowEpochMs(),
        },
        credential,
      );
      return `Bearer ${formatRunnerCredential(credential)}`;
    },
    aJob: () => {
      const job: QueuedStageJob = {
        id: StageJobId.generate(ids),
        orgId,
        projectId: ProjectId.generate(ids),
        ticketId: TicketId.generate(ids),
        runId: RunId.generate(ids),
        stage: 'build',
        attempt: 1,
        baseCommit,
        queuedAtEpochMs: clock.nowEpochMs(),
        status: 'queued',
        lease: { status: 'available', fencingToken: parsed(parseFencingToken(0)) },
      };
      jobs.add(job);
      return job;
    },
    runnerWrite: (authorization, path, payload, key = `key-${String((keys += 1))}`) =>
      server.inject({
        method: 'POST',
        url: `/v1/orgs/${orgId}/stage-jobs/${path}`,
        headers: { authorization, 'idempotency-key': key },
        ...(payload === undefined ? {} : { payload }),
      }),
    repositoryOf: (authorization, jobId, fencingToken) =>
      server.inject({
        method: 'GET',
        url: `/v1/orgs/${orgId}/stage-jobs/${jobId}/repository`,
        headers: {
          authorization,
          ...(fencingToken === undefined
            ? {}
            : { 'crewboard-fencing-token': String(fencingToken) }),
        },
      }),
  };
}

let setup: StageJobServer;
let alice: string;
let bob: string;

beforeEach(async () => {
  setup = await aStageJobServer();
  alice = setup.aRunner(setup.orgId, 'runner-1');
  bob = setup.aRunner(setup.orgId, 'runner-2');
});

afterEach(async () => {
  await setup.server.close();
  await rm(setup.bundles.folder, { recursive: true, force: true });
});

const runnerWrite = (...args: Parameters<StageJobServer['runnerWrite']>) =>
  setup.runnerWrite(...args);
const aJob = () => setup.aJob();

describe('POST /v1/orgs/{org_id}/stage-jobs/claim', () => {
  it('answers 204 when no job waits', async () => {
    const response = await runnerWrite(alice, 'claim');
    expect(response.statusCode).toBe(204);
  });

  it('answers the job and its lease, with the claim event’s seq', async () => {
    const job = aJob();
    const response = await runnerWrite(alice, 'claim');
    expect(response.statusCode).toBe(200);
    expect(response.headers['crewboard-event-seq']).toBe('1');
    expect(response.json()).toEqual({
      job: {
        id: job.id,
        project_id: job.projectId,
        ticket_id: job.ticketId,
        run_id: job.runId,
        stage: 'build',
        attempt: 1,
        base_commit: baseCommit,
      },
      lease: {
        fencing_token: 1,
        expires_at: new Date(clock.nowEpochMs() + 30_000).toISOString(),
        lease_duration_ms: 30_000,
      },
    });
  });

  it('replays the same claim for a retried key, instead of claiming twice', async () => {
    aJob();
    aJob();
    const first = await runnerWrite(alice, 'claim', undefined, 'retried-key');
    const retried = await runnerWrite(alice, 'claim', undefined, 'retried-key');
    expect(retried.headers['idempotent-replayed']).toBe('true');
    expect(retried.json()).toEqual(first.json());
    expect(setup.jobs.events).toEqual(['StageJobClaimed']);
  });

  it('refuses a request without a runner credential, ignoring any session cookie', async () => {
    aJob();
    const response = await setup.server.inject({
      method: 'POST',
      url: `/v1/orgs/${setup.orgId}/stage-jobs/claim`,
      headers: { 'idempotency-key': 'k', cookie: 'crewboard_session=example' },
    });
    expect(response.json()).toMatchObject({ status: 401, code: 'RunnerUnauthenticated' });
    expect(setup.jobs.events).toEqual([]);
  });

  it('refuses another organization’s runner', async () => {
    const otherOrg = OrgId.generate(ids);
    const stranger = setup.aRunner(otherOrg, 'runner-3');
    aJob();
    expect((await runnerWrite(stranger, 'claim')).json()).toMatchObject({
      status: 401,
      code: 'RunnerUnauthenticated',
    });
  });
});

describe('the writes on a claimed job', () => {
  async function aClaimedJob() {
    const job = aJob();
    expect((await runnerWrite(alice, 'claim')).statusCode).toBe(200);
    return job;
  }

  it('renew the lease from now', async () => {
    const job = await aClaimedJob();
    clock.advanceMs(10_000);
    const response = await runnerWrite(alice, `${job.id}/renew`, { fencing_token: 1 });
    expect(response.json()).toEqual({
      lease: {
        fencing_token: 1,
        expires_at: new Date(clock.nowEpochMs() + 30_000).toISOString(),
        lease_duration_ms: 30_000,
      },
    });
  });

  it('release the job with its reason', async () => {
    const job = await aClaimedJob();
    const response = await runnerWrite(alice, `${job.id}/release`, {
      fencing_token: 1,
      reason: 'shutdown',
    });
    expect(response.statusCode).toBe(204);
    expect(response.headers['crewboard-event-seq']).toBe('2');
    expect(setup.jobs.job(job.id)).toMatchObject({ status: 'queued' });
  });

  it('complete the job with its outcome', async () => {
    const job = await aClaimedJob();
    const response = await runnerWrite(alice, `${job.id}/complete`, {
      fencing_token: 1,
      outcome: 'failed',
    });
    expect(response.statusCode).toBe(204);
    expect(setup.jobs.job(job.id)).toMatchObject({ status: 'completed', outcome: 'failed' });
  });

  it('answer an expired lease with 409 LeaseExpired', async () => {
    const job = await aClaimedJob();
    clock.advanceMs(30_000);
    expect(
      (await runnerWrite(alice, `${job.id}/renew`, { fencing_token: 1 })).json(),
    ).toMatchObject({ status: 409, code: 'LeaseExpired' });
  });

  it('answer an unknown or malformed job ID with 404', async () => {
    for (const jobId of [StageJobId.generate(ids), 'not-an-id']) {
      expect(
        (await runnerWrite(alice, `${jobId}/renew`, { fencing_token: 1 })).json(),
      ).toMatchObject({ status: 404, code: 'StageJobNotFound' });
    }
  });

  it('refuse a body without a whole fencing token', async () => {
    const job = await aClaimedJob();
    for (const payload of [{}, { fencing_token: -1 }, { fencing_token: 1.5 }]) {
      expect((await runnerWrite(alice, `${job.id}/renew`, payload)).statusCode).toBe(400);
    }
  });

  it('take the token another runner claimed with as stale', async () => {
    const job = await aClaimedJob();
    expect(
      (
        await runnerWrite(bob, `${job.id}/complete`, { fencing_token: 1, outcome: 'failed' })
      ).json(),
    ).toMatchObject({ status: 409, code: 'StaleLease' });
  });
});

describe('GET /v1/orgs/{org_id}/stage-jobs/{job_id}/repository', () => {
  /** A job alice has claimed, with fencing token 1. */
  async function aClaimedJob() {
    const job = aJob();
    expect((await runnerWrite(alice, 'claim')).statusCode).toBe(200);
    return job;
  }

  it('answers the holder the bundle of the job’s project at its base commit', async () => {
    const job = await aClaimedJob();

    const response = await setup.repositoryOf(alice, job.id, 1);

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/x-git-bundle');
    expect(response.headers['content-length']).toBe(String(bundleBytes.length));
    expect(response.body).toBe(bundleBytes);
    expect(setup.bundles.requests).toEqual([
      { orgId: setup.orgId, projectId: job.projectId, baseCommit },
    ]);
    // The bundle is removed once it has been sent.
    await expect.poll(() => readdir(setup.bundles.folder)).toEqual([]);
  });

  it('records nothing and leaves the lease as it was', async () => {
    const job = await aClaimedJob();
    const before = setup.jobs.job(job.id);
    await setup.repositoryOf(alice, job.id, 1);
    expect(setup.jobs.job(job.id)).toEqual(before);
    expect(setup.jobs.events).toEqual(['StageJobClaimed']);
  });

  it.each([
    ['busy', 'BundleBuildsBusy'],
    ['timed-out', 'BundleBuildTimedOut'],
  ] as const)('answers 503 with Retry-After when the build is %s', async (outcome, code) => {
    const job = await aClaimedJob();
    setup.bundles.next = outcome;
    const response = await setup.repositoryOf(alice, job.id, 1);
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.json()).toMatchObject({ code });
  });

  it('answers 409 when the base commit is not on main', async () => {
    const job = await aClaimedJob();
    setup.bundles.next = 'base-commit-unavailable';
    const response = await setup.repositoryOf(alice, job.id, 1);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'BaseCommitUnavailable' });
  });

  it('refuses another runner, an expired lease and an unknown job before building', async () => {
    const job = await aClaimedJob();
    expect((await setup.repositoryOf(bob, job.id, 1)).json()).toMatchObject({
      code: 'StaleLease',
    });
    expect((await setup.repositoryOf(alice, 'not-a-job-id', 1)).statusCode).toBe(404);
    expect((await setup.repositoryOf(alice, StageJobId.generate(ids), 1)).json()).toMatchObject({
      code: 'StageJobNotFound',
    });
    clock.advanceMs(30_000);
    expect((await setup.repositoryOf(alice, job.id, 1)).json()).toMatchObject({
      code: 'LeaseExpired',
    });
    expect(setup.bundles.requests).toEqual([]);
  });

  it('requires a runner credential and a fencing token', async () => {
    const job = await aClaimedJob();
    expect((await setup.repositoryOf('Bearer nothing', job.id, 1)).statusCode).toBe(401);
    expect((await setup.repositoryOf(alice, job.id, undefined)).statusCode).toBe(400);
    expect((await setup.repositoryOf(alice, job.id, 'one')).statusCode).toBe(400);
    expect(setup.bundles.requests).toEqual([]);
  });
});

// The contract of every runner write on a stage job (ADR 0008): sent with a token another claim
// has replaced, it gets 409 StaleLease and changes nothing. The routes come from the server's own
// OpenAPI description, so a new one is covered here, or this test fails until it is.

/** What each fenced write sends besides its token, by the action after the job's ID. */
const otherFields: Readonly<Record<string, object>> = {
  renew: {},
  release: { reason: 'shutdown' },
  complete: { outcome: 'succeeded' },
};

const fencedPath = /^\/v1\/orgs\/\{org_id\}\/stage-jobs\/\{job_id\}\/([a-z-]+)$/;

/** Every write the server describes under a stage job's path, by its action. */
async function fencedActions(): Promise<readonly string[]> {
  await setup.server.ready();
  // Safe: @fastify/swagger always returns an OpenAPI document, which has a paths object.
  const document = setup.server.swagger() as { paths: Record<string, Record<string, unknown>> };
  return Object.entries(document.paths).flatMap(([path, operations]) => {
    const action = fencedPath.exec(path)?.[1];
    const writes = Object.keys(operations).filter((method) =>
      ['post', 'put', 'patch', 'delete'].includes(method),
    );
    return action === undefined ? [] : writes.map(() => action);
  });
}

describe('every runner write on a stage job', () => {
  it('is one this contract knows how to call', async () => {
    expect([...(await fencedActions())].sort()).toEqual(Object.keys(otherFields).sort());
  });

  it.each(Object.keys(otherFields))(
    '%s refuses a stale token with 409 and changes nothing',
    async (action) => {
      const alice = setup.aRunner(setup.orgId, 'runner-1');
      const bob = setup.aRunner(setup.orgId, 'runner-2');
      const job = setup.aJob();
      expect((await setup.runnerWrite(alice, 'claim')).statusCode).toBe(200);
      clock.advanceMs(30_000);
      expect((await setup.runnerWrite(bob, 'claim')).statusCode).toBe(200);
      const before = setup.jobs.job(job.id);
      const eventsBefore = [...setup.jobs.events];

      const response = await setup.runnerWrite(alice, `${job.id}/${action}`, {
        fencing_token: 1,
        ...otherFields[action],
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'StaleLease' });
      expect(setup.jobs.job(job.id)).toEqual(before);
      expect(setup.jobs.events).toEqual(eventsBefore);
    },
  );
});

// Reads on a stage job are fenced too (ADR 0028): only the lease's current holder may read the
// job's repository. Like the writes above, the routes come from the server's own description.
describe('every runner read on a stage job', () => {
  async function fencedReads(): Promise<readonly string[]> {
    await setup.server.ready();
    // Safe: @fastify/swagger always returns an OpenAPI document, which has a paths object.
    const document = setup.server.swagger() as { paths: Record<string, Record<string, unknown>> };
    return Object.entries(document.paths).flatMap(([path, operations]) => {
      const action = fencedPath.exec(path)?.[1];
      return action === undefined || !('get' in operations) ? [] : [action];
    });
  }

  it('is one this contract knows how to call', async () => {
    expect(await fencedReads()).toEqual(['repository']);
  });

  it('refuses a stale token with 409, building nothing', async () => {
    const job = setup.aJob();
    expect((await setup.runnerWrite(alice, 'claim')).statusCode).toBe(200);
    clock.advanceMs(30_000);
    expect((await setup.runnerWrite(bob, 'claim')).statusCode).toBe(200);

    const response = await setup.repositoryOf(alice, job.id, 1);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'StaleLease' });
    expect(setup.bundles.requests).toEqual([]);
  });
});
