// What agents' tool calls store and record, in a real Postgres, through the use cases.
import { createHash } from 'node:crypto';
import {
  attachAgentArtifact,
  claimNextJob,
  listAgentDependencies,
  postAgentProgress,
  readAgentTicket,
  requestAgentReview,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import {
  defaultRunnerEngines,
  capabilityFor,
  eventCatalogue,
  parseCapabilityLifetime,
  parseLeaseDuration,
} from '@crewboard/domain';
import { ProjectId, RunnerId, TicketId, type Result } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { progressStoreIn } from '../stage-jobs/progress-store.ts';
import { createStageJobReader } from '../stage-jobs/stage-job-reader.ts';
import { stageJobStoreIn } from '../stage-jobs/stage-job-store.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { anOrganization, aQueuedStageJob, aUser } from '../test-support/seed.ts';
import { createTicketReader } from '../tickets/ticket-reader.ts';
import { withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { agentArtifactStoreIn, agentReviewStoreIn } from './agent-stores.ts';
import { createDependencyReader } from './dependency-reader.ts';
import { createToolCallLog, toolCallLogIn } from './tool-call-log.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(33));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = AbortSignal.timeout(60_000);
const tracer = createRecordingTracer();

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

/** A leased job whose ticket waits for another, with its run's capability. */
async function aRun() {
  const { owner, app } = postgres;
  const orgId = await anOrganization(owner, ids);
  const userId = await aUser(owner, ids);
  const projectId = ProjectId.generate(ids);
  const [ticketId, blockerId] = [TicketId.generate(ids), TicketId.generate(ids)];
  await owner.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
    projectId,
    orgId,
    'EXAMPLE',
    'Example Project',
  ]);
  await owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
     VALUES ($1, $3, $4, 'Add a greeting', '', 'backend', now()),
            ($2, $3, $4, 'Set up the project', '', 'infra', now())`,
    [ticketId, blockerId, orgId, projectId],
  );
  await owner.query(
    `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
     VALUES ($1, $2, $3, $4, now())`,
    [orgId, projectId, ticketId, blockerId],
  );
  const runnerId = RunnerId.generate(ids);
  await owner.query(
    `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
     VALUES ($1, $2, 'example-runner', $3, $4, now(), now())`,
    [runnerId, orgId, createHash('sha256').update(runnerId).digest(), userId],
  );
  await aQueuedStageJob(owner, ids, {
    orgId,
    projectId,
    ticketId,
    queuedAtEpochMs: clock.nowEpochMs(),
  });
  const inOrg = <T>(work: (transaction: OrgTransaction) => Promise<T>) =>
    withOrgTransaction(app, orgId, work, { signal: AbortSignal.timeout(10_000) });
  const claim = async () => {
    const claimed = await inOrg((transaction) =>
      claimNextJob(
        {
          clock,
          ids,
          tracer,
          store: stageJobStoreIn(transaction, eventStore),
          leaseDurationMs: parsed(parseLeaseDuration(30_000)),
        },
        { runnerId, engines: defaultRunnerEngines, traceId },
      ),
    );
    if (claimed.kind === 'none') {
      throw new Error('Expected a job to claim.');
    }
    return claimed.job;
  };
  const job = await claim();
  /** The runner gives the job back to the queue, keeping its token. */
  const handBack = () =>
    owner.query(
      `UPDATE stage_jobs SET status = 'queued', lease_id = NULL, holder_runner_id = NULL,
         lease_expires_at = NULL WHERE id = $1`,
      [job.id],
    );
  const capability = capabilityFor(job, clock, {
    lifetimeMs: parsed(parseCapabilityLifetime(600_000)),
  });
  const write = <T>(work: (deps: ReturnType<typeof writeDeps>) => Promise<T>) =>
    inOrg((transaction) => work(writeDeps(transaction)));
  /** The events the run's agent caused, as stored. */
  const agentEvents = async () =>
    (
      await owner.query<{ type: string; actor: unknown; payload: Record<string, unknown> }>(
        `SELECT type, actor, payload FROM events
         WHERE org_id = $1 AND actor ->> 'kind' = 'agent' ORDER BY seq`,
        [orgId],
      )
    ).rows;
  const call = { capability, traceId };
  return {
    ...{ orgId, projectId, ticketId, blockerId },
    ...{ job, call, claim, handBack, write, agentEvents },
  };
}

function writeDeps(transaction: OrgTransaction) {
  return {
    clock,
    ids,
    tracer,
    store: stageJobStoreIn(transaction, eventStore),
    log: toolCallLogIn(transaction, eventStore),
    progress: progressStoreIn(transaction),
    artifacts: agentArtifactStoreIn(transaction, eventStore),
    reviews: agentReviewStoreIn(transaction, eventStore),
    maxArtifactBytes: 1_000,
  };
}

async function rowsOf(table: 'stage_job_artifacts' | 'stage_job_review_requests', jobId: string) {
  const found = await postgres.owner.query<Record<string, unknown>>(
    `SELECT * FROM ${table} WHERE job_id = $1`,
    [jobId],
  );
  return found.rows;
}

describe('the tools that read', () => {
  const readDeps = () => ({
    clock,
    tracer,
    jobs: createStageJobReader({ pool: postgres.app }),
    log: createToolCallLog({ pool: postgres.app, eventStore }),
    tickets: createTicketReader({ pool: postgres.app, eventStore }),
    dependencies: createDependencyReader({ pool: postgres.app }),
  });

  it('answer the run’s ticket and what it waits for, recording each decision', async () => {
    const run = await aRun();
    const own = { ...run.call, ticketId: undefined };
    expect(parsed(await readAgentTicket(readDeps(), own, signal)).ticket.title).toBe(
      'Add a greeting',
    );
    expect(await listAgentDependencies(readDeps(), own, signal)).toEqual({
      ok: true,
      value: [
        {
          ...{ id: run.blockerId, key: 'EXAMPLE-2', title: 'Set up the project' },
          ...{ lane: 'infra', status: 'Draft' },
        },
      ],
    });
    const refused = { ...run.call, ticketId: run.blockerId };
    expect(await readAgentTicket(readDeps(), refused, signal)).toMatchObject({
      error: { code: 'WrongTicket' },
    });

    const ofRun = {
      org_id: run.orgId,
      project_id: run.projectId,
      ticket_id: run.ticketId,
      run_id: run.job.runId,
      job_id: run.job.id,
      fencing_token: 1,
    };
    const actor = { kind: 'agent', run_id: run.job.runId };
    const decided = (tool: string, decision: string, reason: string | null) => ({
      type: 'tool_call.decided',
      actor,
      payload: { ...ofRun, tool, decision, reason },
    });
    expect(await run.agentEvents()).toEqual([
      decided('get_ticket', 'allowed', null),
      decided('list_dependencies', 'allowed', null),
      decided('get_ticket', 'refused', 'wrong_ticket'),
    ]);
  });
});

describe('the tools that write', () => {
  it('store the agent’s words beside events that hold only IDs', async () => {
    const run = await aRun();
    await run.write((deps) => postAgentProgress(deps, { ...run.call, text: 'Half done.' }, signal));
    const { artifactId } = parsed(
      await run.write((deps) =>
        attachAgentArtifact(deps, { ...run.call, name: 'Notes', text: 'Naïve ✓' }, signal),
      ),
    );
    await run.write((deps) => requestAgentReview(deps, { ...run.call, summary: 'Done.' }, signal));

    const at = new Date(clock.nowEpochMs());
    expect(await rowsOf('stage_job_artifacts', run.job.id)).toEqual([
      {
        org_id: run.orgId,
        id: artifactId,
        job_id: run.job.id,
        fencing_token: 1,
        name: 'Notes',
        body: 'Naïve ✓',
        attached_at: at,
      },
    ]);
    expect(await rowsOf('stage_job_review_requests', run.job.id)).toEqual([
      {
        org_id: run.orgId,
        job_id: run.job.id,
        fencing_token: 1,
        summary: 'Done.',
        requested_at: at,
      },
    ]);
    const events = await run.agentEvents();
    expect(events.map((event) => event.type)).toEqual([
      'tool_call.decided',
      'tool_call.decided',
      'artifact.attached',
      'tool_call.decided',
      'review.requested',
    ]);
    expect(events[2]?.payload['artifact_id']).toBe(artifactId);
    expect(JSON.stringify(events)).not.toMatch(/Notes|Naïve|Done|Half/);
  });

  it('change nothing with a capability from before the job was claimed again, but record the refusal', async () => {
    const run = await aRun();
    await run.handBack();
    await run.claim();
    const refusals = await run.write(async (deps) => [
      await postAgentProgress(deps, { ...run.call, text: 'Late.' }, signal),
      await attachAgentArtifact(deps, { ...run.call, name: 'Notes', text: 'Late.' }, signal),
      await requestAgentReview(deps, { ...run.call, summary: 'Late.' }, signal),
    ]);
    expect(refusals.map((answer) => !answer.ok && answer.error.code)).toEqual([
      'StaleCapability',
      'StaleCapability',
      'StaleCapability',
    ]);
    expect(await rowsOf('stage_job_artifacts', run.job.id)).toEqual([]);
    expect(await rowsOf('stage_job_review_requests', run.job.id)).toEqual([]);
    expect((await run.agentEvents()).map(({ payload }) => payload['reason'])).toEqual([
      'stale_capability',
      'stale_capability',
      'stale_capability',
    ]);
  });

  it('let each lease of a job ask for a review once', async () => {
    const run = await aRun();
    const ask = (call: typeof run.call) =>
      run.write((deps) => requestAgentReview(deps, { ...call, summary: 'Done.' }, signal));
    expect((await ask(run.call)).ok).toBe(true);
    expect(await ask(run.call)).toMatchObject({ error: { code: 'ReviewAlreadyRequested' } });
    await run.handBack();
    const next = capabilityFor(await run.claim(), clock, {
      lifetimeMs: parsed(parseCapabilityLifetime(600_000)),
    });
    expect((await ask({ ...run.call, capability: next })).ok).toBe(true);
  });
});
