import {
  agentTools,
  parseCapabilityLifetime,
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  type QueuedStageJob,
  type RunCapability,
} from '@crewboard/domain';
import {
  err,
  ok,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { claimNextJob } from '../stage-jobs/stage-jobs.ts';
import { createInMemoryStageJobs } from '../stage-jobs/test-support.ts';
import { createRecordingTracer } from '../testing.ts';
import { authorizeToolCall, mintRunCapability } from './capabilities.ts';
import type { CapabilityTokens } from './ports.ts';

const startEpochMs = 1_800_000_000_000;
const signal = createManualCancellation().signal;

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

/** Tokens that only name a capability kept in memory; real ones are the server's. */
function inMemoryTokens(): CapabilityTokens {
  const signed = new Map<string, RunCapability>();
  return {
    sign: (capability) => {
      const token = `example-token-${String(signed.size + 1)}`;
      signed.set(token, capability);
      return Promise.resolve(token);
    },
    verify: (token) => {
      const capability = signed.get(token);
      return Promise.resolve(
        capability === undefined
          ? err({ code: 'InvalidCapability', message: 'Not a capability token.' })
          : ok(capability),
      );
    },
  };
}

async function aClaimedJob() {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(29));
  const jobs = createInMemoryStageJobs();
  const orgId = OrgId.generate(ids);
  const [alice, bob] = [RunnerId.generate(ids), RunnerId.generate(ids)];
  const tracer = createRecordingTracer();
  const job: QueuedStageJob = {
    id: StageJobId.generate(ids),
    orgId,
    projectId: ProjectId.generate(ids),
    ticketId: TicketId.generate(ids),
    runId: RunId.generate(ids),
    stage: 'build',
    attempt: 1,
    baseCommit: parsed(parseCommitId('c0ffee'.padEnd(40, '0'))),
    queuedAtEpochMs: startEpochMs,
    status: 'queued',
    lease: { status: 'available', fencingToken: parsed(parseFencingToken(0)) },
  };
  jobs.add(job);
  const deps = {
    clock,
    tracer,
    reader: jobs.reader,
    tokens: inMemoryTokens(),
    lifetimeMs: parsed(parseCapabilityLifetime(3_600_000)),
  };
  const claim = (runnerId: RunnerId) =>
    claimNextJob(
      {
        clock,
        ids,
        tracer,
        store: jobs.storeFor(orgId),
        leaseDurationMs: parsed(parseLeaseDuration(30_000)),
      },
      { runnerId, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
    );
  await claim(alice);
  const mint = (holder = alice, token = 1, jobId = job.id) =>
    mintRunCapability(
      deps,
      { orgId, jobId, claim: { holder, fencingToken: parsed(parseFencingToken(token)) } },
      signal,
    );
  const call = (token: string, ticketId = job.ticketId, tool = 'get_ticket') =>
    authorizeToolCall(
      deps,
      { token, tool, resource: { orgId, projectId: job.projectId, ticketId } },
      signal,
    );
  return { clock, ids, jobs, tracer, job, alice, bob, claim, mint, call };
}

describe('mintRunCapability', () => {
  it('gives the lease’s holder a token with the run’s claims and every agent tool', async () => {
    const { mint, call, job, tracer, jobs } = await aClaimedJob();
    const eventsBefore = [...jobs.events];
    const minted = parsed(await mint());
    expect(minted.expiresAtEpochMs).toBe(startEpochMs + 3_600_000);
    expect(parsed(await call(minted.token)).capability).toEqual({
      orgId: job.orgId,
      projectId: job.projectId,
      ticketId: job.ticketId,
      runId: job.runId,
      jobId: job.id,
      fencingToken: 1,
      tools: agentTools,
      expiresAtEpochMs: startEpochMs + 3_600_000,
    });
    expect(jobs.events).toEqual(eventsBefore);
    expect(tracer.spans.map((span) => span.name)).toEqual([
      'app.claimNextJob',
      'app.mintRunCapability',
      'app.authorizeToolCall',
    ]);
  });

  it('refuses another runner, a lease that ran out and an unknown job', async () => {
    const { mint, bob, alice, clock, ids } = await aClaimedJob();
    expect(await mint(bob)).toMatchObject({ error: { code: 'StaleLease' } });
    expect(await mint(alice, 1, StageJobId.generate(ids))).toMatchObject({
      error: { code: 'StageJobNotFound' },
    });
    clock.advanceMs(30_000);
    expect(await mint()).toMatchObject({ error: { code: 'LeaseExpired' } });
  });
});

describe('authorizeToolCall', () => {
  it('answers the leased job the call acts for', async () => {
    const { mint, call, jobs, job } = await aClaimedJob();
    const { token } = parsed(await mint());
    expect(parsed(await call(token)).job).toEqual(jobs.job(job.id));
  });

  it('makes the older token useless once another runner is granted the lease', async () => {
    const { mint, call, claim, clock, bob } = await aClaimedJob();
    const older = parsed(await mint());
    clock.advanceMs(30_000);
    await claim(bob);
    expect(await call(older.token)).toMatchObject({ error: { code: 'StaleCapability' } });
    const newer = parsed(await mint(bob, 2));
    expect((await call(newer.token)).ok).toBe(true);
  });

  it('refuses a token it did not sign, a wrong ticket and an unknown tool', async () => {
    const { mint, call, ids, job } = await aClaimedJob();
    const { token } = parsed(await mint());
    expect(await call('not-a-token')).toMatchObject({ error: { code: 'InvalidCapability' } });
    expect(await call(token, TicketId.generate(ids))).toMatchObject({
      error: { code: 'WrongTicket' },
    });
    expect(await call(token, job.ticketId, 'merge')).toMatchObject({
      error: { code: 'ToolNotAllowed' },
    });
  });
});
