// A job that builds on an earlier run's work: the claim names that run, the bundle holds its
// branch, and the ticket carries what the last check found. A job from main names none of them.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInMemoryRunBranches,
  createInMemoryRunners,
  createInMemoryStageJobs,
  createRecordingTracer,
  exampleJobTicket,
} from '@crewboard/app/testing';
import {
  defaultRunnerEngines,
  parseCapabilityLifetime,
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  parseRunnerName,
  runBranchName,
  ticketIdOf,
  type QueuedStageJob,
} from '@crewboard/domain';
import { OrgId, ProjectId, RunId, RunnerId, StageJobId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCapabilityTokens } from '../auth/capability-tokens.ts';
import { formatRunnerCredential } from '../auth/runner-credentials.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { createRateLimiter } from '../http/rate-limit.ts';
import type { BundleRequest } from '../repositories/bundles.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(44);
const ids = createSeededIdGenerator(clock, random);

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const baseCommit = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-stage-job-base-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** A server with one queued job starting from `baseRunId`, and a runner that claims it. */
async function aClaimedJob(baseRunId: RunId | null, notes: string | null) {
  const runners = createInMemoryRunners();
  const jobs = createInMemoryStageJobs();
  const requests: BundleRequest[] = [];
  const orgId = OrgId.generate(ids);
  runners.addOrganization(orgId);
  const credential = new Uint8Array(32).fill(7);
  runners.addRunner(
    {
      ...{ id: RunnerId.generate(ids), orgId, name: parsed(parseRunnerName('runner-1')) },
      ...{ approvedBy: UserId.generate(ids), pairedAtEpochMs: clock.nowEpochMs() },
      lastSeenAtEpochMs: clock.nowEpochMs(),
      ...{ engines: defaultRunnerEngines, downloadsDependencies: null, problem: null },
    },
    credential,
  );
  const job: QueuedStageJob = {
    ...{ id: StageJobId.generate(ids), orgId, projectId: ProjectId.generate(ids) },
    ...{ subject: { kind: 'ticket', ticketId: TicketId.generate(ids) } as const },
    ...{ runId: RunId.generate(ids), stage: 'build', role: 'builder' as const },
    ...{ attempt: 1, baseCommit, baseRunId, queuedAtEpochMs: clock.nowEpochMs() },
    status: 'queued',
    lease: { status: 'available', fencingToken: parsed(parseFencingToken(0)) },
  };
  jobs.add(job, { ...exampleJobTicket, notes });
  const server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        ...{ clock, ids, random, idempotentWrites: inMemoryIdempotentWrites() },
        traceId: () => '0af7651916cd43dd8448eb211c80319c',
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
        ...unavailableStageJobDeps(),
        jobTraceparentIn: () => Promise.resolve(null),
        stageJobStoreIn: (transaction) => jobs.storeFor(transaction.orgId),
        leaseDurationMs: parsed(parseLeaseDuration(30_000)),
        stageJobReader: jobs.reader,
        bundler: {
          build: async (request) => {
            requests.push(request);
            const path = join(folder, 'example.bundle');
            await writeFile(path, 'example');
            const dispose = () => rm(path, { force: true });
            return { kind: 'built', bundle: { path, sizeBytes: 7, dispose } };
          },
        },
        progressStoreIn: (transaction) => jobs.progressFor(transaction.orgId),
        branches: createInMemoryRunBranches().branches,
        capabilityTokens: createCapabilityTokens({
          // Made anew on every run: no key is ever committed, not even a fake one.
          privateKey: generateKeyPairSync('ed25519').privateKey,
          clock,
        }),
        capabilityLifetimeMs: parsed(parseCapabilityLifetime(3_600_000)),
        maxBranchBytes: 1024 * 1024,
        tempDir: folder,
      },
      tickets: unavailableTicketDeps(),
    },
  );
  const authorization = `Bearer ${formatRunnerCredential(credential)}`;
  const claim = await server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/stage-jobs/claim`,
    headers: { authorization, 'idempotency-key': 'example-claim' },
  });
  const read = (what: 'repository' | 'ticket') =>
    server.inject({
      method: 'GET',
      url: `/v1/orgs/${orgId}/stage-jobs/${job.id}/${what}`,
      headers: { authorization, 'crewboard-fencing-token': '1' },
    });
  return { server, job, claim, requests, read };
}

describe('the work a stage job starts from', () => {
  it('is an earlier run’s branch, with what the last check found', async () => {
    const baseRunId = RunId.generate(ids);
    const { server, job, claim, requests, read } = await aClaimedJob(baseRunId, 'A test failed.');
    expect(claim.json()).toMatchObject({
      job: { base_commit: baseCommit, base_run_id: baseRunId },
    });
    expect((await read('repository')).statusCode).toBe(200);
    expect(requests).toMatchObject([
      { baseCommit, baseBranch: runBranchName(ticketIdOf(job), baseRunId) },
    ]);
    expect((await read('ticket')).json()).toMatchObject({ notes: 'A test failed.' });
    await server.close();
  });

  it('is main, without notes, for a ticket’s first run', async () => {
    const { server, claim, requests, read } = await aClaimedJob(null, null);
    expect(claim.json()).toMatchObject({ job: { base_run_id: null } });
    expect((await read('repository')).statusCode).toBe(200);
    expect(requests).toMatchObject([{ baseCommit, baseBranch: null }]);
    expect((await read('ticket')).json()).toMatchObject({ notes: null });
    await server.close();
  });
});
