import {
  simulatedEngine,
  capabilityFor,
  claimStageJob,
  parseCapabilityLifetime,
  parseCommitId,
  parseLeaseDuration,
  TicketStatus,
  type QueuedStageJob,
  type RunCapability,
} from '@crewboard/domain';
import {
  OrgId,
  PlanProposalId,
  ProjectId,
  RunId,
  RunnerId,
  TicketId,
  UserId,
  type BriefId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createInMemoryAgentTools } from '../agent-tools/test-support.ts';
import { proposeAgentPlan } from '../agent-tools/write-tools.ts';
import { maxPageSize } from '../paging.ts';
import { projectNotFound } from '../projects/repository-ports.ts';
import { createInMemoryStageJobs } from '../stage-jobs/test-support.ts';
import { createRecordingTracer } from '../testing.ts';
import {
  approveBriefPlan,
  failBriefPlanning,
  listPlanBriefs,
  readJobBrief,
  readPlanBrief,
  rejectBriefPlan,
  startPlannerAttempt,
  submitPlanBrief,
} from './plans.ts';
import { createInMemoryBriefs } from './test-support.ts';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = createManualCancellation().signal;

function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

const baseCommit = value(parseCommitId('c0ffee'.padEnd(40, '0')));

const aPlan = {
  tickets: [
    { key: 'schema', title: 'Add the schema', lane: 'backend' },
    { key: 'api', title: 'Serve the API', lane: 'backend', blocked_by: ['schema'] },
    { key: 'docs', title: 'Document it', lane: 'docs' },
  ],
};

function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(41));
  const tracer = createRecordingTracer();
  const briefs = createInMemoryBriefs();
  const jobs = createInMemoryStageJobs();
  const tools = createInMemoryAgentTools();
  const orgId = OrgId.generate(ids);
  const projectId = ProjectId.generate(ids);
  const person = UserId.generate(ids);
  briefs.addProject(orgId, projectId);
  const deps = { clock, ids, tracer, store: briefs.storeFor(orgId) };

  const submit = async () =>
    value(
      await submitPlanBrief(deps, {
        projectId,
        submittedBy: person,
        title: 'A notes page',
        text: 'People keep notes on a page of their own.',
        traceId,
      }),
    ).brief;

  /** Queues the brief's next planner job and claims it, as a runner would. */
  const claimPlannerJob = async (briefId: BriefId, runId = RunId.generate(ids)) => {
    const started = value(
      await startPlannerAttempt(deps, {
        ...{ orgId, projectId, briefId, runId, baseCommit },
        ...{ taskToken: new Uint8Array([1]), traceId },
      }),
    );
    if (started.kind !== 'queued') {
      throw new Error('Expected a queued job.');
    }
    const queued = briefs.jobs.get(started.jobId) as QueuedStageJob;
    const { job } = value(
      claimStageJob(queued, deps, {
        runner: RunnerId.generate(ids),
        engine: simulatedEngine,
        durationMs: value(parseLeaseDuration(60_000)),
      }),
    );
    jobs.add(job);
    briefs.addJob(orgId, job);
    const capability: RunCapability = capabilityFor(job, clock, {
      lifetimeMs: value(parseCapabilityLifetime(600_000)),
    });
    return { job, capability, runId };
  };

  const propose = (capability: RunCapability, plan: unknown) =>
    proposeAgentPlan(
      { clock, ids, tracer, store: jobs.storeFor(orgId), log: tools.log, briefs: deps.store },
      { capability, traceId, plan },
      signal,
    );

  const decision = (briefId: BriefId, proposalId: PlanProposalId) => ({
    projectId,
    briefId,
    proposalId,
    decidedBy: person,
    traceId,
  });

  return {
    clock,
    ids,
    briefs,
    jobs,
    tools,
    orgId,
    projectId,
    person,
    deps,
    submit,
    claimPlannerJob,
    propose,
    decision,
  };
}

describe('submitPlanBrief', () => {
  it('records a brief to plan', async () => {
    const setup = aSetup();
    const brief = await setup.submit();

    expect(brief).toMatchObject({ status: 'planning', title: 'A notes page' });
    expect(setup.briefs.events).toEqual(['BriefSubmitted']);
  });

  it('refuses a project whose repository is not ready, and an unknown project', async () => {
    const setup = aSetup();
    const notReady = ProjectId.generate(setup.ids);
    setup.briefs.addProject(setup.orgId, notReady, false);
    const input = { submittedBy: setup.person, title: 'A', text: 'B', traceId };

    expect(await submitPlanBrief(setup.deps, { ...input, projectId: notReady })).toMatchObject({
      ok: false,
      error: { code: 'RepositoryNotReady' },
    });
    expect(
      await submitPlanBrief(setup.deps, { ...input, projectId: ProjectId.generate(setup.ids) }),
    ).toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
    expect(setup.briefs.events).toEqual([]);
  });
});

describe('proposeAgentPlan', () => {
  it('returns every problem of an invalid plan, after recording the allowed call', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const refused = await setup.propose(capability, {
      tickets: [aPlan.tickets[1], { key: 'api', title: '', lane: 'qa' }],
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'InvalidPlan' } });
    expect(!refused.ok && 'problems' in refused.error && refused.error.problems).toHaveLength(4);
    expect(
      setup.tools.events.map(({ event }) =>
        event.type === 'ToolCallDecided' ? event.payload.decision : event.type,
      ),
    ).toEqual(['allowed']);
    expect(setup.briefs.proposals(brief.id)).toEqual([]);
  });

  it('stores a valid plan as the brief’s latest proposal, numbered in order', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);

    const first = value(await setup.propose(capability, aPlan));
    const second = value(await setup.propose(capability, aPlan));

    expect([first.number, second.number]).toEqual([1, 2]);
    expect(setup.briefs.brief(brief.id)).toMatchObject({
      status: 'proposed',
      latestProposalId: second.proposalId,
    });
  });

  it('is refused to a ticket’s run', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const ticketRun: RunCapability = {
      ...capability,
      subject: {
        kind: 'ticket',
        // Any ticket: the policy refuses the tool before it looks.
        ticketId: TicketId.generate(setup.ids),
      },
      tools: ['get_ticket', 'post_progress'],
    };

    expect(await setup.propose(ticketRun, aPlan)).toMatchObject({
      ok: false,
      error: { code: 'ToolNotAllowed' },
    });
  });
});

describe('approveBriefPlan', () => {
  it('creates the plan’s tickets and edges, every ticket Ready, in one save', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const { proposalId } = value(await setup.propose(capability, aPlan));

    const approved = value(
      await approveBriefPlan(setup.deps, setup.decision(brief.id, proposalId)),
    );

    expect(approved.brief).toMatchObject({ status: 'approved', proposalId });
    const [schema, api, docs] = approved.ticketIds;
    expect([...setup.briefs.tickets.values()].map((ticket) => ticket.status)).toEqual([
      TicketStatus.Ready,
      TicketStatus.Ready,
      TicketStatus.Ready,
    ]);
    expect(setup.briefs.edges).toEqual(new Map([[api, new Set([schema])]]));
    expect(docs).toBeDefined();
    expect(setup.briefs.events.slice(-8)).toEqual([
      'PlanApproved',
      ...['TicketCreated', 'TicketCreated', 'TicketCreated'],
      'BlockerAdded',
      ...['TicketMarkedReady', 'TicketMarkedReady', 'TicketMarkedReady'],
    ]);
  });

  it('refuses the older proposal once the planner proposed again', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const first = value(await setup.propose(capability, aPlan));
    value(await setup.propose(capability, aPlan));

    expect(
      await approveBriefPlan(setup.deps, setup.decision(brief.id, first.proposalId)),
    ).toMatchObject({ ok: false, error: { code: 'ProposalSuperseded' } });
    expect(setup.briefs.tickets.size).toBe(0);
  });

  it('answers the same approval again without creating anything', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const { proposalId } = value(await setup.propose(capability, aPlan));
    value(await approveBriefPlan(setup.deps, setup.decision(brief.id, proposalId)));
    const eventsBefore = setup.briefs.events.length;

    const again = value(await approveBriefPlan(setup.deps, setup.decision(brief.id, proposalId)));

    expect(again).toMatchObject({ ticketIds: [], eventSeq: eventsBefore });
    expect(setup.briefs.tickets.size).toBe(3);
    expect(
      await rejectBriefPlan(setup.deps, { ...setup.decision(brief.id, proposalId), reason: 'No' }),
    ).toMatchObject({ ok: false, error: { code: 'BriefDecided' } });
  });

  it('refuses an unknown brief and proposal, and another project’s brief', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const unknown = PlanProposalId.generate(setup.ids);

    expect(await approveBriefPlan(setup.deps, setup.decision(brief.id, unknown))).toMatchObject({
      ok: false,
      error: { code: 'PlanProposalNotFound' },
    });
    const other = ProjectId.generate(setup.ids);
    setup.briefs.addProject(setup.orgId, other);
    expect(
      await approveBriefPlan(setup.deps, {
        ...setup.decision(brief.id, unknown),
        projectId: other,
      }),
    ).toMatchObject({ ok: false, error: { code: 'BriefNotFound' } });
  });
});

describe('rejectBriefPlan', () => {
  it('keeps the reason on the brief, and creates nothing', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const { proposalId } = value(await setup.propose(capability, aPlan));

    const rejected = value(
      await rejectBriefPlan(setup.deps, {
        ...setup.decision(brief.id, proposalId),
        reason: ' Split the API ticket. ',
      }),
    );

    expect(rejected.brief).toMatchObject({ status: 'rejected', reason: 'Split the API ticket.' });
    expect(setup.briefs.tickets.size).toBe(0);
    expect(setup.briefs.events.at(-1)).toBe('PlanRejected');
  });

  it('refuses an empty reason', async () => {
    const setup = aSetup();
    const brief = await setup.submit();

    expect(
      await rejectBriefPlan(setup.deps, {
        ...setup.decision(brief.id, PlanProposalId.generate(setup.ids)),
        reason: ' ',
      }),
    ).toMatchObject({ ok: false, error: { code: 'InvalidPlanRejectionReason' } });
  });
});

describe('the planner’s attempts', () => {
  it('queue a planner’s job from main, and abandon an open one before the next', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const runId = RunId.generate(setup.ids);
    const first = value(
      await startPlannerAttempt(setup.deps, {
        ...{ orgId: setup.orgId, projectId: setup.projectId, briefId: brief.id, runId },
        ...{ baseCommit, taskToken: new Uint8Array([1]), traceId },
      }),
    );
    const second = value(
      await startPlannerAttempt(setup.deps, {
        ...{ orgId: setup.orgId, projectId: setup.projectId, briefId: brief.id, runId },
        ...{ baseCommit, taskToken: new Uint8Array([2]), traceId },
      }),
    );

    if (first.kind !== 'queued' || second.kind !== 'queued') {
      throw new Error('Expected queued jobs.');
    }
    expect(setup.briefs.jobs.get(first.jobId)).toMatchObject({ status: 'abandoned' });
    expect(setup.briefs.jobs.get(second.jobId)).toMatchObject({
      status: 'queued',
      subject: { kind: 'brief', briefId: brief.id },
      stage: 'plan',
      attempt: 2,
      baseCommit,
      baseRunId: null,
    });
  });

  it('queue nothing once the brief has a proposal, and fail only a brief still planning', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability, runId } = await setup.claimPlannerJob(brief.id);
    value(await setup.propose(capability, aPlan));

    expect(
      await startPlannerAttempt(setup.deps, {
        ...{ orgId: setup.orgId, projectId: setup.projectId, briefId: brief.id, runId },
        ...{ baseCommit, taskToken: new Uint8Array([3]), traceId },
      }),
    ).toEqual({ ok: true, value: { kind: 'done', status: 'proposed' } });
    expect(await failBriefPlanning(setup.deps, { briefId: brief.id, traceId })).toEqual({
      ok: true,
      value: { status: 'proposed' },
    });

    const other = await setup.submit();
    expect(await failBriefPlanning(setup.deps, { briefId: other.id, traceId })).toEqual({
      ok: true,
      value: { status: 'planning_failed' },
    });
    expect(setup.briefs.events.at(-1)).toBe('BriefPlanningFailed');
  });

  it('abandons the job no runner came for', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const runId = RunId.generate(setup.deps.ids);
    value(
      await startPlannerAttempt(setup.deps, {
        ...{ orgId: setup.orgId, projectId: setup.projectId, briefId: brief.id, runId },
        ...{ baseCommit, taskToken: new Uint8Array([1]), traceId },
      }),
    );
    value(await failBriefPlanning(setup.deps, { briefId: brief.id, runId, traceId }));

    expect(setup.briefs.events.slice(-2)).toEqual(['StageJobAbandoned', 'BriefPlanningFailed']);
  });
});

describe('reading', () => {
  it('answers a brief with its latest proposal', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { capability } = await setup.claimPlannerJob(brief.id);
    const { proposalId } = value(await setup.propose(capability, aPlan));
    const read = value(
      await readPlanBrief(
        { reader: setup.briefs.reader, tracer: setup.deps.tracer },
        { orgId: setup.orgId, projectId: setup.projectId, briefId: brief.id },
        signal,
      ),
    );

    expect(read.latestProposal?.id).toBe(proposalId);
  });

  it('names the planner’s run once its first job is queued, and none before', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const readBrief = async () =>
      value(
        await readPlanBrief(
          { reader: setup.briefs.reader, tracer: setup.deps.tracer },
          { orgId: setup.orgId, projectId: setup.projectId, briefId: brief.id },
          signal,
        ),
      );
    expect((await readBrief()).plannerRunId).toBeUndefined();

    const { runId } = await setup.claimPlannerJob(brief.id);

    expect((await readBrief()).plannerRunId).toBe(runId);
  });

  it('lists a project’s briefs newest first, a page at a time', async () => {
    const setup = aSetup();
    const submitted = [];
    for (let index = 0; index < 3; index += 1) {
      submitted.push(await setup.submit());
      setup.clock.advanceMs(1);
    }
    const [oldest, middle, newest] = submitted;
    const list = (beforeId: BriefId | undefined) =>
      listPlanBriefs(
        { reader: setup.briefs.reader, tracer: setup.deps.tracer },
        { orgId: setup.orgId, projectId: setup.projectId, beforeId, limit: 2 },
        signal,
      );

    const first = value(await list(undefined));
    expect(first.briefs.map((brief) => brief.id)).toEqual([newest?.id, middle?.id]);
    expect(first.nextBeforeId).toBe(middle?.id);
    expect(first.eventSeq).toBe(setup.briefs.events.length);
    const second = value(await list(first.nextBeforeId));
    expect(second.briefs.map((brief) => brief.id)).toEqual([oldest?.id]);
    expect(second).not.toHaveProperty('nextBeforeId');
    expect(setup.deps.tracer.spans.at(-1)?.name).toBe('app.listPlanBriefs');
  });

  it('refuses to list the briefs of another organization’s project', async () => {
    const setup = aSetup();
    await setup.submit();

    expect(
      await listPlanBriefs(
        { reader: setup.briefs.reader, tracer: setup.deps.tracer },
        {
          orgId: OrgId.generate(setup.ids),
          projectId: setup.projectId,
          beforeId: undefined,
          limit: 2,
        },
        signal,
      ),
    ).toEqual({ ok: false, error: projectNotFound });
  });

  it('refuses a page size out of range, as a bug', async () => {
    const setup = aSetup();
    const list = (limit: number) =>
      listPlanBriefs(
        { reader: setup.briefs.reader, tracer: setup.deps.tracer },
        { orgId: setup.orgId, projectId: setup.projectId, beforeId: undefined, limit },
        signal,
      );

    await expect(list(0)).rejects.toThrow(RangeError);
    await expect(list(maxPageSize + 1)).rejects.toThrow(RangeError);
  });

  it('gives the holder of a planner’s job its brief, and refuses a stale claim', async () => {
    const setup = aSetup();
    const brief = await setup.submit();
    const { job } = await setup.claimPlannerJob(brief.id);
    const deps = { clock: setup.clock, reader: setup.briefs.reader, tracer: setup.deps.tracer };
    const claim = { holder: job.lease.holder, fencingToken: job.lease.fencingToken };

    expect(await readJobBrief(deps, { orgId: setup.orgId, jobId: job.id, claim }, signal)).toEqual({
      ok: true,
      value: { title: brief.title, text: brief.text },
    });
    expect(
      await readJobBrief(
        deps,
        {
          orgId: setup.orgId,
          jobId: job.id,
          claim: { ...claim, fencingToken: job.lease.fencingToken + 1 } as typeof claim,
        },
        signal,
      ),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
  });
});
