// The members' reads of runs over an in-memory reader: what a run and a page of its progress look
// like, where traces open, and who may read them. The Postgres reader has tests of its own.
import {
  runJobNotFound,
  runNotFound,
  type ProgressPage,
  type RunReader,
  type RunSnapshot,
} from '@crewboard/app';
import {
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryIdentityStore,
  exampleJobTicket,
} from '@crewboard/app/testing';
import {
  parseRunnerEngines,
  simulatedEngine,
  claimStageJob,
  completeStageJob,
  parseCommitId,
  parseLeaseDuration,
  parseOrganizationName,
  queueStageJob,
  startSession,
  type StageJobResult,
} from '@crewboard/domain';
import {
  err,
  ok,
  OrgId,
  PasskeyId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  UserId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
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
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(59));
const traceId = '0af7651916cd43dd8448eb211c80319c';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const orgId = OrgId.generate(ids);
const projectId = ProjectId.generate(ids);
const ticketId = TicketId.generate(ids);
const runId = RunId.generate(ids);
const runnerId = RunnerId.generate(ids);
const work = {
  orgId,
  projectId,
  subject: { kind: 'ticket' as const, ticketId },
  runId,
  stage: 'build',
  role: 'builder' as const,
  baseCommit: parsed(parseCommitId('c0ffee'.padEnd(40, '0'))),
  baseRunId: null,
};
const { job: queued } = queueStageJob({ clock, ids }, work, undefined);
const { job: leased } = parsed(
  claimStageJob(
    queued,
    { clock, ids },
    {
      runner: runnerId,
      engine: simulatedEngine,
      durationMs: parsed(parseLeaseDuration(30_000)),
    },
  ),
);

const snapshot: RunSnapshot = {
  runId,
  projectId,
  subject: work.subject,
  ticket: { key: exampleJobTicket.key, title: exampleJobTicket.title },
  jobs: [
    {
      job: leased,
      leasedAtEpochMs: clock.nowEpochMs(),
      progressPrunedAtEpochMs: null,
      traceId,
      waitingFor: null,
      limits: { timeMinutes: 60, steps: 300, outputMib: 64 },
    },
  ],
  runnerNames: new Map([[runnerId, '<b>runner</b>']]),
  eventSeq: 12,
};

const page: ProgressPage = {
  entries: [
    {
      seq: 5,
      recordedAtEpochMs: clock.nowEpochMs(),
      entry: { kind: 'message', text: 'Reading <script>' },
    },
    {
      seq: 6,
      recordedAtEpochMs: clock.nowEpochMs(),
      entry: {
        kind: 'tool_call',
        id: 'call-1',
        title: 'Run tests',
        tool: 'execute',
        status: 'pending',
      },
    },
  ],
  jobEnded: true,
};

/** The run the reader answers; a test may set another. */
let runShown = snapshot;

const reader: RunReader = {
  read: (inOrg, id) =>
    Promise.resolve(inOrg === orgId && id === runId ? ok(runShown) : err(runNotFound)),
  readProgress: (inOrg, id, jobId, request) => {
    if (inOrg !== orgId || id !== runId) {
      return Promise.resolve(err(runNotFound));
    }
    if (jobId !== leased.id) {
      return Promise.resolve(err(runJobNotFound));
    }
    return Promise.resolve(
      ok({
        ...page,
        entries: page.entries
          .filter((entry) => entry.seq > request.afterSeq)
          .slice(0, request.limit),
      }),
    );
  },
};

let server: FastifyInstance | undefined;

afterEach(async () => {
  runShown = snapshot;
  await server?.close();
  server = undefined;
});

/** A server over the reader, and the cookie of a member of `orgId` (or of another organization). */
async function aServer(
  options: { readonly traceUrlTemplate?: string; readonly memberOf?: OrgId } = {},
) {
  const identities: InMemoryIdentityStore = createInMemoryIdentityStore();
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random: createSeededRandom(2) },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  identities.addMembership(
    options.memberOf ?? orgId,
    parsed(parseOrganizationName('Example Org')),
    userId,
    'member',
  );
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        clock,
        ids,
        identityStore: identities,
        idempotentWrites: inMemoryIdempotentWrites(),
        tracer: createRecordingTracer(),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: {
        ...unavailableStageJobDeps(),
        runReader: reader,
        traceUrlTemplate: options.traceUrlTemplate,
      },
      tickets: unavailableTicketDeps(),
    },
  );
  const cookie = `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}`;
  return { server, cookie };
}

const runPath = `/v1/orgs/${orgId}/runs/${runId}`;

describe('GET /v1/orgs/{org_id}/runs/{run_id}', () => {
  it('shows the run’s jobs, the runner holding the lease, and where the trace opens', async () => {
    const { server: app, cookie } = await aServer({
      traceUrlTemplate: 'http://localhost:16686/trace/{trace_id}',
    });

    const response = await app.inject({ url: runPath, headers: { cookie } });

    expect(response.statusCode).toBe(200);
    expect(response.headers['crewboard-event-seq']).toBe('12');
    expect(response.json()).toEqual({
      id: runId,
      project_id: projectId,
      subject: {
        ...{ kind: 'ticket', ticket_id: ticketId },
        ...{ ticket_key: 'EXAMPLE-1', ticket_title: 'Add a greeting' },
      },
      jobs: [
        {
          status: 'leased',
          id: leased.id,
          stage: 'build',
          attempt: 1,
          queued_at: new Date(leased.queuedAtEpochMs).toISOString(),
          trace_url: `http://localhost:16686/trace/${traceId}`,
          runner: { id: runnerId, name: '<b>runner</b>' },
          engine: 'sim',
          contract_version: 2,
          limits: { time_minutes: 60, steps: 300, output_mib: 64 },
          leased_at: new Date(clock.nowEpochMs()).toISOString(),
          lease_expires_at: new Date(leased.lease.expiresAtEpochMs).toISOString(),
        },
      ],
    });
  });

  it('shows how many requests a finished job’s runner allowed and refused', async () => {
    const { server: app, cookie } = await aServer();
    const [job] = snapshot.jobs;
    const result = {
      outcome: 'failed' as const,
      ...{ reason: 'agent_failed' as const, message: 'Example.', change: null, test: null },
    };
    for (const [permissions, shown] of [
      [{ permissions: { allowed: 4, refused: 2 } }, { allowed: 4, refused: 2 }],
      [{}, null],
    ] as const) {
      const { job: done } = parsed(
        completeStageJob(leased, clock, {
          holder: runnerId,
          fencingToken: leased.lease.fencingToken,
          result: { ...result, ...permissions },
        }),
      );
      runShown = { ...snapshot, jobs: [{ ...job, job: done }] };
      const response = await app.inject({ url: runPath, headers: { cookie } });
      expect(response.json()).toMatchObject({
        jobs: [{ status: 'completed', permissions: shown }],
      });
    }
  });

  it('shows what a finished job used, why it failed, and both runs of its tests', async () => {
    const { server: app, cookie } = await aServer();
    const [job] = snapshot.jobs;
    const test = { status: 'failed' as const, exitCode: 1, durationMs: 80, outputTail: 'not ok 1' };
    const { job: done } = parsed(
      completeStageJob(leased, clock, {
        holder: runnerId,
        fencingToken: leased.lease.fencingToken,
        result: {
          ...{ outcome: 'failed', reason: 'tests_failed', message: 'Example.', change: null },
          ...{ firstTest: test, test: { ...test, outputTail: 'not ok 2' } },
          usage: {
            ...{ turnMs: 1_500, steps: 124, outputBytes: 2_048 },
            tokens: { total: 12, input: 10, cachedInput: null, cachedWrite: null, output: 2 },
          },
        },
      }),
    );
    runShown = { ...snapshot, jobs: [{ ...job, job: done }] };

    const response = await app.inject({ url: runPath, headers: { cookie } });

    const shown = { status: 'failed', exit_code: 1, duration_ms: 80 };
    expect(response.json()).toMatchObject({
      jobs: [
        {
          failure: { reason: 'tests_failed', message: 'Example.' },
          limits: { time_minutes: 60, steps: 300, output_mib: 64 },
          usage: {
            ...{ turn_ms: 1_500, steps: 124, output_bytes: 2_048 },
            tokens: { total: 12, input: 10, cached_input: null, cached_write: null, output: 2 },
          },
          first_test: { ...shown, output_tail: 'not ok 1' },
          test: { ...shown, output_tail: 'not ok 2' },
        },
      ],
    });
  });

  it('shows how a finished job’s setup went', async () => {
    const { server: app, cookie } = await aServer();
    const [job] = snapshot.jobs;
    const holder = { holder: runnerId, fencingToken: leased.lease.fencingToken };
    const refusedAddresses = ['registry.example.com:443'];
    const failed: StageJobResult = {
      ...{ outcome: 'failed', reason: 'setup_failed', message: 'Example.' },
      ...{ change: null, test: null },
      setup: {
        ...{ status: 'failed', exitCode: 1, durationMs: 900, outputTail: 'npm error' },
        refusedAddresses,
      },
    };
    const passed: StageJobResult = {
      ...{ outcome: 'succeeded', change: null, test: { status: 'not_configured' } },
      setup: { status: 'passed', durationMs: 4_000 },
    };
    const unprinted = { output_tail: '', refused_addresses: [] };
    for (const [result, shown] of [
      [
        failed,
        {
          ...{ status: 'failed', exit_code: 1, duration_ms: 900, output_tail: 'npm error' },
          refused_addresses: refusedAddresses,
        },
      ],
      [passed, { status: 'passed', exit_code: null, duration_ms: 4_000, ...unprinted }],
    ] as const) {
      const { job: done } = parsed(completeStageJob(leased, clock, { ...holder, result }));
      runShown = { ...snapshot, jobs: [{ ...job, job: done }] };
      const response = await app.inject({ url: runPath, headers: { cookie } });
      expect(response.json()).toMatchObject({ jobs: [{ setup: shown }] });
    }
  });

  it('names the engines a queued job waits for, when no paired runner has any', async () => {
    const { server: app, cookie } = await aServer();
    const [job] = snapshot.jobs;
    const names = parsed(parseRunnerEngines(['alt-sim']));
    for (const [waitingFor, shown] of [
      [names, ['alt-sim']],
      [null, null],
    ] as const) {
      runShown = {
        ...snapshot,
        jobs: [{ ...job, job: queued, leasedAtEpochMs: null, waitingFor }],
      };
      const response = await app.inject({ url: runPath, headers: { cookie } });
      expect(response.json()).toMatchObject({ jobs: [{ status: 'queued', waiting_for: shown }] });
    }
  });

  it('links to no trace when no trace viewer is configured', async () => {
    const { server: app, cookie } = await aServer();

    const response = await app.inject({ url: runPath, headers: { cookie } });

    expect(response.json()).toMatchObject({ jobs: [{ trace_url: null }] });
  });

  it('answers 404 for a run the organization does not have', async () => {
    const { server: app, cookie } = await aServer();

    const response = await app.inject({
      url: `/v1/orgs/${orgId}/runs/${RunId.generate(ids)}`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'RunNotFound' });
  });

  it('refuses a visitor who is not signed in, and a person of another organization', async () => {
    const signedOut = await (await aServer()).server.inject({ url: runPath });
    expect(signedOut.statusCode).toBe(401);
    await server?.close();

    const { server: app, cookie } = await aServer({ memberOf: OrgId.generate(ids) });
    const outsider = await app.inject({ url: runPath, headers: { cookie } });
    expect(outsider.statusCode).toBe(403);
  });

  it('refuses a run ID that is not one', async () => {
    const { server: app, cookie } = await aServer();

    const response = await app.inject({
      url: `/v1/orgs/${orgId}/runs/not-a-run`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('GET /v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress', () => {
  const progressPath = `${runPath}/jobs/${leased.id}/progress`;

  it('pages the job’s progress after an entry, as the agent wrote it', async () => {
    const { server: app, cookie } = await aServer();

    const response = await app.inject({ url: `${progressPath}?after=5`, headers: { cookie } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        {
          seq: 6,
          recorded_at: new Date(clock.nowEpochMs()).toISOString(),
          entry: page.entries[1]?.entry,
        },
      ],
      last_seq: 6,
      job_ended: true,
    });
  });

  it('answers an empty page with the position it was asked from', async () => {
    const { server: app, cookie } = await aServer();

    const response = await app.inject({ url: `${progressPath}?after=9`, headers: { cookie } });

    expect(response.json()).toEqual({ items: [], last_seq: 9, job_ended: true });
  });

  it('refuses a page larger than 200 entries, and a negative position', async () => {
    const { server: app, cookie } = await aServer();

    for (const query of ['limit=201', 'limit=0', 'after=-1']) {
      const response = await app.inject({ url: `${progressPath}?${query}`, headers: { cookie } });
      expect(response.statusCode, query).toBe(400);
    }
  });

  it('answers 404 for a job that is not the run’s', async () => {
    const { server: app, cookie } = await aServer();

    const response = await app.inject({
      url: `${runPath}/jobs/${StageJobId.generate(ids)}/progress`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'StageJobNotFound' });
  });

  it('refuses a visitor who is not signed in', async () => {
    const { server: app } = await aServer();

    expect((await app.inject({ url: progressPath })).statusCode).toBe(401);
  });
});
