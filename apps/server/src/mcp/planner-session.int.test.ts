// A planner's scripted session against real Postgres (ADR 0037): a person submits a brief, a
// planner run proposes a plan through propose_plan, and the person approves exactly the latest
// proposal, which makes its tickets Ready. The worker's part, queuing the planner's job, is taken
// here through the same use case. Runs against the migrated Compose stack.
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import {
  claimNextJob,
  completeJob,
  mintRunCapability,
  recordProgress,
  startPlannerAttempt,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import {
  agentArtifactStoreIn,
  agentReviewStoreIn,
  briefStoreIn,
  createBriefReader,
  createDependencyReader,
  createProjectSummaryStore,
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createPool,
  createRunReader,
  createStageJobReader,
  createTicketReader,
  createToolCallLog,
  plannerStoreIn,
  progressStoreIn,
  stageJobStoreIn,
  readJobTraceparent,
  toolCallLogIn,
  withOrgTransaction,
  type DatabasePool,
} from '@crewboard/db';
import { aPairedRunner, aReadyProject, exampleBaseCommit } from '@crewboard/db/testing';
import {
  defaultRunnerEngines,
  eventCatalogue,
  parseCapabilityLifetime,
  parseCommitId,
  parseLeaseDuration,
} from '@crewboard/domain';
import {
  BriefId,
  OrgId,
  RunId,
  type ProjectId,
  type Result,
  type RunnerId,
} from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { builtInScripts, parseScriptCatalogue } from '@crewboard/sim';
import { playSession } from '@crewboard/sim/testing';
import { createUseCaseTracer } from '@crewboard/telemetry';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createCapabilityTokens } from '../auth/capability-tokens.ts';
import { sessionCookieName } from '../auth/cookies.ts';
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
const origin = 'http://localhost:5173';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;
let address: string;

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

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
        ids,
        random: systemRandom,
        tracer,
        traceId: currentTraceId,
        identityStore: createIdentityStore({ pool: app, eventStore, clock }),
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
        runReader: createRunReader({ pool: app, eventStore }),
        traceUrlTemplate: 'http://localhost:16686/trace/{trace_id}',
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
        briefStoreIn: (transaction) => briefStoreIn(transaction, eventStore),
        briefReader: createBriefReader({ pool: app, eventStore }),
      },
    },
  );
  address = await server.listen({ host: '127.0.0.1', port: 0 });
}, 60_000);

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

const aKey = () => `example-${crypto.randomUUID()}`;

function post(
  url: string,
  auth: { readonly cookie?: string; readonly bearer?: string },
  body: object,
) {
  return server.inject({
    method: 'POST',
    url,
    headers: {
      origin,
      'idempotency-key': `"${aKey()}"`,
      ...(auth.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${auth.cookie}` }),
      ...(auth.bearer === undefined ? {} : { authorization: `Bearer ${auth.bearer}` }),
    },
    payload: body,
  });
}

/** Queues the brief's planner job, as the worker's workflow does, and claims it as a runner. */
async function aClaimedPlannerJob(
  orgId: OrgId,
  project: ProjectId,
  briefId: BriefId,
  runnerId: RunnerId,
) {
  const signal = AbortSignal.timeout(10_000);
  await withOrgTransaction(
    app,
    orgId,
    async (transaction) =>
      parsed(
        await startPlannerAttempt(
          {
            clock,
            ids,
            tracer: createRecordingTracer(),
            store: plannerStoreIn(transaction, eventStore),
          },
          {
            ...{ orgId, projectId: project, briefId, runId: RunId.generate(ids) },
            ...{
              baseCommit: parsed(parseCommitId(exampleBaseCommit)),
              taskToken: new Uint8Array([1]),
            },
            traceId,
          },
        ),
      ),
    { signal },
  );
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
        { runnerId, engines: defaultRunnerEngines, traceId },
      ),
    { signal },
  );
  if (claimed.kind === 'none') {
    throw new Error('Expected a planner’s job to claim.');
  }
  const claim = { holder: runnerId, fencingToken: claimed.job.lease.fencingToken };
  const { token } = parsed(
    await mintRunCapability(
      {
        clock,
        reader: createStageJobReader({ pool: app }),
        tokens,
        tracer,
        lifetimeMs: parsed(parseCapabilityLifetime(600_000)),
      },
      { orgId, jobId: claimed.job.id, claim },
      signal,
    ),
  );
  return { job: claimed.job, claim, token };
}

/**
 * The built-in scripts, and one that proposes again with a changed plan: the same call again would
 * be answered from the first, since a tool call runs once per lease, request and arguments.
 */
const scripts = (() => {
  const catalogue = parseScriptCatalogue([
    ...builtInScripts().values(),
    {
      id: 'plan-again',
      steps: [
        {
          kind: 'call_tool',
          tool: 'propose_plan',
          arguments: {
            tickets: [
              { key: 'greeting', title: 'Add a greeting function', lane: 'backend' },
              {
                key: 'docs',
                title: 'Document the greeting',
                lane: 'docs',
                blocked_by: ['greeting'],
              },
              { key: 'notes', title: 'Write the release notes', lane: 'docs' },
            ],
          },
        },
      ],
      end: 'end_turn',
    },
  ]);
  if (!catalogue.ok) {
    throw new Error(catalogue.error.message);
  }
  return catalogue.value;
})();

function planWith(orgId: OrgId, token: string, script: 'plan-brief' | 'plan-again') {
  return playSession({
    scripts,
    prompt: `script: ${script}`,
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
}

it('takes a brief to a proposal and an approval, which makes the plan’s tickets Ready', async () => {
  const person = await aSignedUpPerson(createIdentityStore({ pool: app, eventStore, clock }));
  const orgId = parsed(OrgId.parse(person.orgId));
  const projectId = await aReadyProject(superuser, ids, orgId);
  const runnerId = await aPairedRunner(superuser, ids, { orgId, approvedBy: person.userId });
  const projectUrl = `/v1/orgs/${orgId}/projects/${projectId}`;

  const submitted = await post(`${projectUrl}/briefs`, person, {
    title: 'A greeting',
    text: 'Greet people by name.',
  });
  expect(submitted.statusCode).toBe(201);
  const briefId = parsed(BriefId.parse(submitted.json<{ id: string }>().id));
  const briefUrl = `${projectUrl}/briefs/${briefId}`;

  // The planner proposes a plan with a problem, then one that passes; then it proposes again.
  const first = await aClaimedPlannerJob(orgId, projectId, briefId, runnerId);
  expect(first.job.subject).toEqual({ kind: 'brief', briefId });
  expect((await planWith(orgId, first.token, 'plan-brief')).stopReason).toBe('end_turn');
  const firstProposal = await superuser.query<{ id: string }>(
    'SELECT id FROM plan_proposals WHERE org_id = $1 AND brief_id = $2',
    [orgId, briefId],
  );
  expect((await planWith(orgId, first.token, 'plan-again')).stopReason).toBe('end_turn');

  const events = await superuser.query<{ type: string; tool: string | null }>(
    `SELECT type, payload->>'tool' AS tool FROM events
     WHERE org_id = $1 AND actor->>'kind' = 'agent' ORDER BY seq`,
    [orgId],
  );
  // Every call is allowed; the invalid plan comes back as a tool error and stores nothing.
  expect(events.rows.map(({ type, tool }) => tool ?? type)).toEqual([
    'propose_plan',
    'propose_plan',
    'plan.proposed',
    'propose_plan',
    'plan.proposed',
  ]);

  const read = await server.inject({
    method: 'GET',
    url: briefUrl,
    headers: { cookie: `${sessionCookieName}=${person.cookie}` },
  });
  const snapshot = read.json<{
    brief: { status: string; latest_proposal_id: string };
    latest_proposal: {
      id: string;
      number: number;
      tickets: { key: string; blocked_by: string[] }[];
    };
  }>();
  expect(snapshot.brief.status).toBe('proposed');
  expect(snapshot.latest_proposal.number).toBe(2);
  expect(snapshot.latest_proposal.tickets.map(({ key, blocked_by }) => [key, blocked_by])).toEqual([
    ['greeting', []],
    ['docs', ['greeting']],
    ['notes', []],
  ]);

  const stale = await post(`${briefUrl}/approve`, person, {
    proposal_id: firstProposal.rows[0]?.id,
  });
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ code: 'ProposalSuperseded' });

  const latest = { proposal_id: snapshot.latest_proposal.id };
  expect((await post(`${briefUrl}/approve`, { bearer: first.token }, latest)).statusCode).toBe(401);
  expect((await post(`${briefUrl}/approve`, {}, latest)).statusCode).toBe(401);

  const approved = await post(`${briefUrl}/approve`, person, latest);
  expect(approved.statusCode).toBe(200);
  const ticketIds = approved.json<{ ticket_ids: string[] }>().ticket_ids;
  expect(ticketIds).toHaveLength(3);
  const reread = await server.inject({
    method: 'GET',
    url: briefUrl,
    headers: { cookie: `${sessionCookieName}=${person.cookie}` },
  });
  expect(reread.json()).toMatchObject({ brief: { ticket_ids: ticketIds } });
  const tickets = await superuser.query<{ status: string; blockers: string }>(
    `SELECT t.status, count(b.blocker_id)::text AS blockers FROM tickets AS t
     LEFT JOIN ticket_blockers AS b ON b.org_id = t.org_id AND b.ticket_id = t.id
     WHERE t.org_id = $1 AND t.id = ANY($2::uuid[]) GROUP BY t.id, t.status ORDER BY t.id`,
    [orgId, ticketIds],
  );
  expect(tickets.rows.map(({ status }) => status)).toEqual(['Ready', 'Ready', 'Ready']);
  expect(tickets.rows.map(({ blockers }) => blockers).toSorted()).toEqual(['0', '0', '1']);

  // The planner proposed, so its run's success is taken.
  const completed = await withOrgTransaction(
    app,
    orgId,
    (transaction) =>
      completeJob(
        {
          clock,
          tracer,
          store: stageJobStoreIn(transaction, eventStore),
          branches: {
            tipOf: () => Promise.reject(new Error('A planner has no branch.')),
            importBundle: () => Promise.reject(new Error('A planner has no branch.')),
          },
        },
        {
          jobId: first.job.id,
          claim: first.claim,
          result: { outcome: 'succeeded', change: null, test: { status: 'not_configured' } },
          traceId,
        },
        AbortSignal.timeout(10_000),
      ),
    { signal: AbortSignal.timeout(10_000) },
  );
  expect(completed.ok).toBe(true);
}, 120_000);

it('shows members the planner’s run and its progress, and nobody else', async () => {
  const person = await aSignedUpPerson(createIdentityStore({ pool: app, eventStore, clock }));
  const outsider = await aSignedUpPerson(createIdentityStore({ pool: app, eventStore, clock }));
  const orgId = parsed(OrgId.parse(person.orgId));
  const projectId = await aReadyProject(superuser, ids, orgId);
  const runnerId = await aPairedRunner(superuser, ids, { orgId, approvedBy: person.userId });
  const projectUrl = `/v1/orgs/${orgId}/projects/${projectId}`;
  const submitted = await post(`${projectUrl}/briefs`, person, {
    title: 'A greeting',
    text: 'Greet people by name.',
  });
  const briefId = parsed(BriefId.parse(submitted.json<{ id: string }>().id));
  const { job, claim } = await aClaimedPlannerJob(orgId, projectId, briefId, runnerId);
  await withOrgTransaction(
    app,
    orgId,
    (transaction) =>
      recordProgress(
        {
          clock,
          tracer,
          store: stageJobStoreIn(transaction, eventStore),
          progress: progressStoreIn(transaction),
        },
        {
          jobId: job.id,
          claim,
          entries: [{ kind: 'message', text: '<script>alert(1)</script> Reading the brief.' }],
        },
      ),
    { signal: AbortSignal.timeout(10_000) },
  );
  const read = (url: string, cookie: string) =>
    server.inject({ url, headers: { cookie: `${sessionCookieName}=${cookie}` } });

  const brief = await read(`${projectUrl}/briefs/${briefId}`, person.cookie);
  expect(brief.json()).toMatchObject({ planner_run_id: job.runId });
  const listed = await read(`${projectUrl}/briefs`, person.cookie);
  expect(listed.json()).toMatchObject({ items: [{ id: briefId, status: 'planning' }] });

  const runUrl = `/v1/orgs/${orgId}/runs/${job.runId}`;
  const run = await read(runUrl, person.cookie);
  expect(run.statusCode).toBe(200);
  expect(run.json()).toMatchObject({
    subject: { kind: 'brief', brief_id: briefId },
    jobs: [
      {
        id: job.id,
        status: 'leased',
        stage: 'plan',
        runner: { id: runnerId, name: 'example-runner' },
        trace_url: `http://localhost:16686/trace/${traceId}`,
      },
    ],
  });
  const progress = await read(`${runUrl}/jobs/${job.id}/progress`, person.cookie);
  expect(progress.json()).toMatchObject({
    items: [
      { seq: 1, entry: { kind: 'message', text: '<script>alert(1)</script> Reading the brief.' } },
    ],
    last_seq: 1,
    job_ended: false,
  });

  // Row-level security as well as membership: another organization's member sees nothing.
  expect((await read(runUrl, outsider.cookie)).statusCode).toBe(403);
  const theirs = await read(`/v1/orgs/${outsider.orgId}/runs/${job.runId}`, outsider.cookie);
  expect(theirs.statusCode).toBe(404);
}, 60_000);
