// A scripted session against real Postgres (P1-31): the simulated agent reads its ticket, posts
// progress, attaches a document and asks for a review through the MCP server, which records each
// call. Runs against the migrated Compose stack, like runners.int.test.ts.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { claimNextJob, mintRunCapability } from '@crewboard/app';
import {
  agentArtifactStoreIn,
  agentReviewStoreIn,
  createDependencyReader,
  createProjectSummaryStore,
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createPool,
  createStageJobReader,
  createTicketReader,
  createToolCallLog,
  progressStoreIn,
  stageJobStoreIn,
  readJobTraceparent,
  toolCallLogIn,
  withOrgTransaction,
  type DatabasePool,
} from '@crewboard/db';
import { aQueuedStageJob } from '@crewboard/db/testing';
import {
  defaultRunnerEngines,
  eventCatalogue,
  parseCapabilityLifetime,
  parseLeaseDuration,
} from '@crewboard/domain';
import { ProjectId, RunnerId, TicketId, type Result } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { playSession } from '@crewboard/sim/testing';
import {
  createUseCaseTracer,
  currentTraceCarrier,
  inRemoteTrace,
  startTelemetry,
  type Telemetry,
} from '@crewboard/telemetry';
import { createRecordingExporter } from '@crewboard/telemetry/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createCapabilityTokens } from '../auth/capability-tokens.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { currentTraceId } from '../http/trace-id.ts';
import { buildServer } from '../server.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';

const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

const ids = systemIdGenerator;
const clock = systemClock;
const tracer = createUseCaseTracer();
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const tokens = createCapabilityTokens({
  // Made anew on every run: no key is ever committed, not even a fake one.
  privateKey: generateKeyPairSync('ed25519').privateKey,
  clock,
});

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;
let telemetry: Telemetry;
const recording = createRecordingExporter();
let address: string;

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

beforeAll(async () => {
  // Registered process-wide, so once for the file; spans are read after it shuts down.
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
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        clock,
        ids,
        random: systemRandom,
        tracer,
        traceId: currentTraceId,
        idempotentWrites: createIdempotentWrites({ pool: app, clock }),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: {
        ...unavailableStageJobDeps(),
        jobTraceparentIn: readJobTraceparent,
        stageJobStoreIn: (transaction) => stageJobStoreIn(transaction, eventStore),
        stageJobReader: createStageJobReader({ pool: app }),
        progressStoreIn,
        capabilityTokens: tokens,
        agentTools: {
          log: createToolCallLog({ pool: app, eventStore }),
          dependencyReader: createDependencyReader({ pool: app }),
          summaryReader: createProjectSummaryStore({ pool: app }),
          logIn: (transaction) => toolCallLogIn(transaction, eventStore),
          artifactStoreIn: (transaction) => agentArtifactStoreIn(transaction, eventStore),
          reviewStoreIn: (transaction) => agentReviewStoreIn(transaction, eventStore),
          maxArtifactBytes: 256 * 1024,
        },
      },
      tickets: {
        ...unavailableTicketDeps(),
        ticketReader: createTicketReader({ pool: app, eventStore }),
      },
    },
  );
  address = await server.listen({ host: '127.0.0.1', port: 0 });
}, 60_000);

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

/** A job of a new organization that a runner has claimed, and its run's token. */
async function aClaimedJob(traceparent?: string) {
  const { orgId, userId } = await aSignedUpPerson(
    createIdentityStore({ pool: app, eventStore, clock }),
  );
  const [projectId, ticketId] = [ProjectId.generate(ids), TicketId.generate(ids)];
  await superuser.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
    projectId,
    orgId,
    'EXAMPLE',
    'Example Project',
  ]);
  await superuser.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
     VALUES ($1, $2, $3, 'Add a greeting', '', 'backend', now())`,
    [ticketId, orgId, projectId],
  );
  const runnerId = RunnerId.generate(ids);
  await superuser.query(
    `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
     VALUES ($1, $2, 'example-runner', $3, $4, now(), now())`,
    [runnerId, orgId, createHash('sha256').update(runnerId).digest(), userId],
  );
  const jobId = await aQueuedStageJob(superuser, ids, {
    orgId,
    projectId,
    ticketId,
    queuedAtEpochMs: clock.nowEpochMs(),
    ...(traceparent === undefined ? {} : { traceparent }),
  });
  const signal = AbortSignal.timeout(10_000);
  const claimed = await withOrgTransaction(
    app,
    orgId,
    (transaction) =>
      claimNextJob(
        {
          clock,
          ids,
          tracer,
          store: stageJobStoreIn(transaction, eventStore),
          leaseDurationMs: parsed(parseLeaseDuration(60_000)),
        },
        { runnerId, engines: defaultRunnerEngines, traceId: currentTraceId() },
      ),
    { signal },
  );
  if (claimed.kind === 'none') {
    throw new Error('Expected a job to claim.');
  }
  const { token } = parsed(
    await mintRunCapability(
      {
        clock,
        reader: createStageJobReader({ pool: app }),
        tokens,
        tracer,
        lifetimeMs: parsed(parseCapabilityLifetime(600_000)),
      },
      {
        orgId,
        jobId,
        claim: { holder: runnerId, fencingToken: claimed.job.lease.fencingToken },
      },
      signal,
    ),
  );
  return { orgId, jobId, token };
}

it('lets a scripted agent work its ticket, recording every call', async () => {
  const { orgId, jobId, token } = await aClaimedJob();

  const played = await playSession({
    prompt: 'script: work-ticket',
    cwd: join('/', 'workspace', 'example'),
    mcpServers: [
      {
        type: 'http',
        name: 'crewboard',
        url: `${address}/v1/orgs/${orgId}/mcp`,
        headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      },
    ],
  });

  expect(played.stopReason).toBe('end_turn');
  expect(
    played.updates.flatMap((update) =>
      update.sessionUpdate === 'tool_call_update' ? [update.status] : [],
    ),
  ).toEqual(Array.from({ length: 6 }, () => 'completed'));

  const events = await superuser.query<{ type: string; tool: string | null; decision: string }>(
    `SELECT type, payload->>'tool' AS tool, payload->>'decision' AS decision
     FROM events WHERE org_id = $1 AND actor->>'kind' = 'agent' ORDER BY seq`,
    [orgId],
  );
  expect(
    events.rows.map(({ type, tool, decision }) =>
      type === 'tool_call.decided' ? `${String(tool)} ${decision}` : type,
    ),
  ).toEqual([
    'get_ticket allowed',
    'list_dependencies allowed',
    'post_progress allowed',
    'attach_artifact allowed',
    'artifact.attached',
    'request_review allowed',
    'review.requested',
  ]);

  const counts = await superuser.query<{ progress: number; artifacts: number; reviews: number }>(
    `SELECT
       (SELECT count(*)::int FROM stage_job_progress WHERE job_id = $1) AS progress,
       (SELECT count(*)::int FROM stage_job_artifacts WHERE job_id = $1) AS artifacts,
       (SELECT count(*)::int FROM stage_job_review_requests WHERE job_id = $1) AS reviews`,
    [jobId],
  );
  expect(counts.rows).toEqual([{ progress: 1, artifacts: 1, reviews: 1 }]);
}, 60_000);

it('records a runner’s and its agent’s spans in the stage’s trace', async () => {
  const stageTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const { orgId, jobId, token } = await aClaimedJob(`00-${stageTraceId}-00f067aa0ba902b7-01`);
  const traceparent = await withOrgTransaction(
    app,
    orgId,
    (transaction) => readJobTraceparent(transaction, jobId),
    { signal: AbortSignal.timeout(10_000) },
  );

  // As the runner does with a claimed job: one span in the job's trace, whose context the agent
  // is given. The runner's own tests check that it does this.
  await inRemoteTrace({ traceparent }, () =>
    createUseCaseTracer('@crewboard/runner').inActiveSpan('runner.run_job', () =>
      playSession({
        prompt: 'script: work-ticket',
        cwd: join('/', 'workspace', 'example'),
        mcpServers: [
          {
            type: 'http',
            name: 'crewboard',
            url: `${address}/v1/orgs/${orgId}/mcp`,
            headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
          },
        ],
        meta: { ...currentTraceCarrier() },
      }),
    ),
  );
  await telemetry.shutdown();

  const inStage = recording
    .spans()
    .filter((span) => span.spanContext().traceId === stageTraceId)
    .map((span) => span.name);
  expect(inStage).toContain('runner.run_job');
  expect(inStage.filter((name) => name === 'mcp.tool')).toHaveLength(5);
}, 60_000);
