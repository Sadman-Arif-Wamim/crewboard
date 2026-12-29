import {
  simulatedEngine,
  abandonStageJob,
  claimStageJob,
  completeStageJob,
  createTicket,
  markReady,
  parseCommitId,
  parseLeaseDuration,
  TicketStatus,
  type CommitId,
  type StageJob,
  type RunFailureReason,
  type StageJobResult,
} from '@crewboard/domain';
import {
  OrgId,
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
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';
import {
  blockTicket,
  enterStage,
  finishTicket,
  maxBlockReasonLength,
  type PipelineRole,
  type TicketPosition,
} from './move-ticket.ts';
import {
  buildNotes,
  maxStageNotesLength,
  stageNotes,
  stageVerdict,
  startStageAttempt,
} from './stage-attempts.ts';
import { createInMemoryPipelines } from './test-support.ts';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commit: CommitId = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));
const change = { commit, diff: { filesChanged: 1, insertions: 3, deletions: 0 } };
const passed = { status: 'passed', durationMs: 120, outputTail: 'ok\n' } as const;
const built: StageJobResult = { outcome: 'succeeded', change, test: passed };
const testsFailed: StageJobResult = {
  outcome: 'failed',
  reason: 'tests_failed',
  message: 'The test command exited with code 1.',
  change: null,
  test: { status: 'failed', exitCode: 1, durationMs: 80, outputTail: 'not ok 1 - greets\n' },
};

/** A project with one ready ticket, which nothing works on yet. */
function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(32));
  const tracer = createRecordingTracer();
  const pipelines = createInMemoryPipelines();
  const deps = { clock, ids, store: pipelines.store, tracer };
  const [orgId, projectId] = [OrgId.generate(ids), ProjectId.generate(ids)];
  const aTicket = () => {
    const draft = createTicket(deps, {
      projectId,
      createdBy: UserId.generate(ids),
      title: 'Add a greeting',
      description: '',
      lane: 'backend',
    });
    const { ticket } = parsed(
      markReady(deps, { ...parsed(draft).ticket, key: exampleTicketKey() }),
    );
    pipelines.tickets.set(ticket.id, ticket);
    return ticket;
  };
  const ticket = aTicket();
  const at = { projectId, ticketId: ticket.id, traceId };
  const ready: TicketPosition = { status: TicketStatus.Ready, runId: null };
  const enter = (from: TicketPosition, role: PipelineRole, sentBack = false) =>
    enterStage(deps, { ...at, from, role, sentBack });
  const start = (runId: RunId, role: 'build' | 'qa' = 'build', more = {}) =>
    startStageAttempt(deps, {
      ...{ ...at, orgId, runId, stage: role, role, taskToken: new Uint8Array([7]) },
      ...{ base: { commit, runId: null }, returnedBy: null, ...more },
    });
  /** A runner claims the job and completes it with `result`. */
  const finish = (jobId: StageJobId, result: StageJobResult) => {
    const runner = RunnerId.generate(ids);
    const durationMs = parsed(parseLeaseDuration(30_000));
    const queued = pipelines.jobs.get(jobId);
    if (queued === undefined) {
      throw new Error('Expected the job.');
    }
    const { job } = parsed(
      claimStageJob(queued, deps, { runner, engine: simulatedEngine, durationMs }),
    );
    const { fencingToken } = job.lease;
    const done = parsed(completeStageJob(job, clock, { holder: runner, fencingToken, result })).job;
    pipelines.jobs.set(jobId, done);
    return done;
  };
  const status = () => pipelines.tickets.get(ticket.id)?.status;
  return {
    ...pipelines,
    clock,
    ids,
    tracer,
    deps,
    aTicket,
    ticket,
    at,
    ready,
    enter,
    start,
    finish,
    status,
  };
}

function runOf(position: TicketPosition): RunId {
  if (position.runId === null) {
    throw new Error('Expected a run.');
  }
  return position.runId;
}

describe('enterStage', () => {
  it('takes a ticket through build, QA and review, with a run for each agent stage', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    const qa = parsed(await setup.enter(build, 'qa'));
    const review = parsed(await setup.enter(qa, 'human'));
    expect([build.status, qa.status, review]).toEqual([
      'InProgress',
      'InQa',
      { status: 'InReview', runId: null },
    ]);
    expect(runOf(qa)).not.toBe(runOf(build));
    expect(setup.events).toEqual(['TicketStarted', 'TicketSubmittedForQa', 'TicketPassedQa']);
    expect(setup.tracer.spans.map((span) => span.name)).toEqual(
      Array.from({ length: 3 }, () => 'app.enterStage'),
    );
  });

  it.each([
    ['QA sends the work back', 'qa', 'build', true, ['TicketFailedQa']],
    ['a build follows QA', 'qa', 'build', false, ['TicketWorkResumed']],
    ['a reviewer asks for changes', 'human', 'build', true, ['TicketChangesRequested']],
    ['a build follows a review', 'human', 'build', false, ['TicketWorkResumed']],
    ['QA follows a review', 'human', 'qa', false, ['TicketWorkResumed', 'TicketSubmittedForQa']],
    ['a review follows a build', 'build', 'human', false, ['TicketSubmittedForReview']],
  ] as const)('makes every transition when %s', async (_when, first, then, sentBack, events) => {
    const setup = aSetup();
    const from = parsed(await setup.enter(setup.ready, first));
    setup.events.length = 0;
    const next = parsed(await setup.enter(from, then, sentBack));
    expect(setup.events).toEqual(events);
    expect(next.status).toBe({ build: 'InProgress', qa: 'InQa', human: 'InReview' }[then]);
  });

  it('starts a ticket whose first stage is QA in one step', async () => {
    const setup = aSetup();
    expect(parsed(await setup.enter(setup.ready, 'qa')).status).toBe('InQa');
    expect(setup.events).toEqual(['TicketStarted', 'TicketSubmittedForQa']);
  });

  it('changes nothing when repeated, and when the next stage is of the same role', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    expect(parsed(await setup.enter(setup.ready, 'build'))).toEqual(build);
    expect(parsed(await setup.enter(build, 'build'))).toEqual(build);
    expect(setup.events).toEqual(['TicketStarted']);
  });

  it('refuses to start a ticket with an unfinished blocker', async () => {
    const setup = aSetup();
    const blocker = setup.aTicket();
    setup.blockerIds.set(setup.ticket.id, [blocker.id]);
    expect(await setup.enter(setup.ready, 'build')).toMatchObject({
      error: { code: 'BlockersNotDone', blockerIds: [blocker.id] },
    });
    expect(setup.events).toEqual([]);
  });

  it('refuses a ticket that is missing, or that something else moved', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    const otherRun = { ...build, runId: RunId.generate(setup.ids) };
    expect(await setup.enter(otherRun, 'qa')).toMatchObject({ error: { code: 'TicketMoved' } });
    expect(await setup.enter(setup.ready, 'human')).toEqual({
      ok: false,
      error: {
        code: 'TicketMoved',
        message: 'The ticket is InProgress, not where its pipeline left it.',
      },
    });
    parsed(await blockTicket(setup.deps, { ...setup.at, reason: 'Waiting.' }));
    const blocked = { status: TicketStatus.Blocked, runId: null };
    expect(await setup.enter(blocked, 'build')).toMatchObject({ error: { code: 'TicketMoved' } });
    const missing = { ...setup.at, ticketId: TicketId.generate(setup.ids) };
    expect(
      await enterStage(setup.deps, { ...missing, from: build, role: 'qa', sentBack: false }),
    ).toMatchObject({ error: { code: 'TicketNotFound' } });
  });
});

describe('finishTicket', () => {
  it.each([
    ['human', ['TicketApproved', 'TicketDone']],
    ['qa', ['TicketPassedQa', 'TicketApproved', 'TicketDone']],
    ['build', ['TicketSubmittedForReview', 'TicketApproved', 'TicketDone']],
  ] as const)('approves a ticket whose last stage was %s, once', async (last, events) => {
    const setup = aSetup();
    const from = parsed(await setup.enter(setup.ready, last));
    setup.events.length = 0;
    const approvedBy = UserId.generate(setup.ids);
    const finish = () => finishTicket(setup.deps, { ...setup.at, from, approvedBy });
    expect(parsed(await finish())).toEqual({ status: 'Done', runId: null });
    expect(parsed(await finish()).status).toBe('Done');
    expect(setup.events).toEqual(events);
    expect(setup.tickets.get(setup.ticket.id)).toMatchObject({ approvedBy });
    expect(setup.tracer.spans.at(-1)?.name).toBe('app.finishTicket');
  });

  it('refuses a ticket that is missing, moved, or was never started', async () => {
    const setup = aSetup();
    const approvedBy = UserId.generate(setup.ids);
    const finish = (from: TicketPosition, ticketId = setup.ticket.id) =>
      finishTicket(setup.deps, { ...setup.at, ticketId, from, approvedBy });
    expect(await finish(setup.ready, TicketId.generate(setup.ids))).toMatchObject({
      error: { code: 'TicketNotFound' },
    });
    expect(await finish({ status: 'InReview', runId: null })).toMatchObject({
      error: { code: 'TicketMoved' },
    });
    setup.blockerIds.set(setup.ticket.id, [setup.aTicket().id]);
    expect(await finish(setup.ready)).toMatchObject({ error: { code: 'BlockersNotDone' } });
    expect(setup.status()).toBe('Ready');
  });
});

describe('blockTicket', () => {
  it('stops the ticket and its open jobs, and keeps the first reason when repeated', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    const attempt = parsed(await setup.start(runOf(build)));
    setup.events.length = 0;
    const blocked = await blockTicket(setup.deps, { ...setup.at, reason: 'The build failed.' });
    expect(parsed(blocked)).toEqual({ status: 'Blocked', runId: null });
    parsed(await blockTicket(setup.deps, { ...setup.at, reason: 'Again.' }));
    expect(setup.events).toEqual(['StageJobAbandoned', 'TicketBlocked']);
    expect(setup.jobs.get(attempt.jobId)).toMatchObject({
      status: 'abandoned',
      reason: 'superseded',
    });
    expect(setup.tickets.get(setup.ticket.id)).toMatchObject({ reason: 'The build failed.' });
    expect(setup.tracer.spans.at(-1)?.name).toBe('app.blockTicket');
  });

  it('keeps the reason to one line without control characters, and to its limit', async () => {
    for (const [reason, kept] of [
      [' bad\u0000file\nline\u001b[31m\u007f\u009f ', 'bad file line [31m'],
      ['~é\u00a0x', '~é\u00a0x'],
      ['x'.repeat(maxBlockReasonLength + 1), 'x'.repeat(maxBlockReasonLength)],
    ] as const) {
      const setup = aSetup();
      parsed(await blockTicket(setup.deps, { ...setup.at, reason }));
      expect(setup.tickets.get(setup.ticket.id)).toMatchObject({ reason: kept });
    }
  });

  it('refuses a missing or finished ticket, and an empty reason', async () => {
    const setup = aSetup();
    const missing = { ...setup.at, ticketId: TicketId.generate(setup.ids) };
    expect(await blockTicket(setup.deps, { ...missing, reason: 'Why.' })).toMatchObject({
      error: { code: 'TicketNotFound' },
    });
    expect(await blockTicket(setup.deps, { ...setup.at, reason: '\n' })).toMatchObject({
      error: { code: 'BlockReasonRequired' },
    });
    const from = parsed(await setup.enter(setup.ready, 'human'));
    const approvedBy = UserId.generate(setup.ids);
    parsed(await finishTicket(setup.deps, { ...setup.at, from, approvedBy }));
    expect(await blockTicket(setup.deps, { ...setup.at, reason: 'Why.' })).toMatchObject({
      error: { code: 'InvalidTransition' },
    });
  });
});

describe('startStageAttempt', () => {
  it('queues the stage’s first job in the ticket’s run, with the waiting attempt’s token', async () => {
    const setup = aSetup();
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    const started = parsed(await setup.start(runId));
    expect(started.kind).toBe('queued');
    expect(setup.jobs.get(started.jobId)).toMatchObject({
      status: 'queued',
      ...{ runId, stage: 'build', attempt: 1, baseCommit: commit, baseRunId: null },
      ...{ subject: { kind: 'ticket', ticketId: setup.ticket.id }, lease: { fencingToken: 0 } },
    });
    expect(setup.attachments.get(started.jobId)).toEqual({
      notes: null,
      taskToken: new Uint8Array([7]),
    });
    expect(setup.tracer.spans.at(-1)?.name).toBe('app.startStageAttempt');
  });

  it('abandons an attempt nobody waits for any more, and starts the next above its token', async () => {
    const setup = aSetup();
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    const first = parsed(await setup.start(runId));
    const queued = setup.jobs.get(first.jobId);
    if (queued === undefined) {
      throw new Error('Expected the job.');
    }
    const lease = {
      runner: RunnerId.generate(setup.ids),
      engine: simulatedEngine,
      durationMs: parsed(parseLeaseDuration(30_000)),
    };
    setup.jobs.set(first.jobId, parsed(claimStageJob(queued, setup.deps, lease)).job);
    const second = parsed(await setup.start(runId));
    const third = parsed(await setup.start(runId));
    expect(setup.jobs.get(first.jobId)).toMatchObject({ reason: 'superseded' });
    expect(setup.jobs.get(second.jobId)).toMatchObject({ status: 'abandoned', attempt: 2 });
    expect(setup.jobs.get(third.jobId)).toMatchObject({
      status: 'queued',
      attempt: 3,
      lease: { fencingToken: 1 },
    });
  });

  it('tries again after a failed attempt, and keeps the verdict of one that decided', async () => {
    const setup = aSetup();
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    const first = parsed(await setup.start(runId));
    setup.finish(first.jobId, testsFailed);
    const second = parsed(await setup.start(runId));
    expect(second.jobId).not.toBe(first.jobId);
    setup.finish(second.jobId, built);
    expect(parsed(await setup.start(runId))).toEqual({
      kind: 'decided',
      jobId: second.jobId,
      verdict: { kind: 'passed', commit },
    });
    expect(setup.jobs.size).toBe(2);
  });

  it('gives the next build what QA found', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    const qa = parsed(await setup.enter(build, 'qa'));
    const base = { commit, runId: runOf(build) };
    const checked = parsed(await setup.start(runOf(qa), 'qa', { base }));
    setup.finish(checked.jobId, testsFailed);
    expect(parsed(await setup.start(runOf(qa), 'qa', { base }))).toEqual({
      kind: 'decided',
      jobId: checked.jobId,
      verdict: { kind: 'returned' },
    });
    const rebuild = parsed(await setup.enter(qa, 'build', true));
    const next = parsed(
      await setup.start(runOf(rebuild), 'build', {
        base,
        returnedBy: { kind: 'job', jobId: checked.jobId },
      }),
    );
    expect(setup.jobs.get(next.jobId)).toMatchObject({ baseRunId: runOf(build) });
    expect(setup.attachments.get(next.jobId)?.notes).toBe(
      'The test command exited with code 1.\n\nnot ok 1 - greets',
    );
    const unknown = await setup.start(runOf(rebuild), 'build', {
      returnedBy: { kind: 'job', jobId: StageJobId.generate(setup.ids) },
    });
    expect(setup.attachments.get(parsed(unknown).jobId)?.notes).toBeNull();
  });

  it('says when QA’s tests failed on its own corrections, which the next build does not have', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    const qa = parsed(await setup.enter(build, 'qa'));
    const base = { commit, runId: runOf(build) };
    const corrected = parsed(await setup.start(runOf(qa), 'qa', { base }));
    const change = { commit, diff: { filesChanged: 1, insertions: 1, deletions: 0 } };
    setup.finish(corrected.jobId, { ...testsFailed, change });
    const rebuild = parsed(await setup.enter(qa, 'build', true));
    const returnedBy = { kind: 'job', jobId: corrected.jobId } as const;
    const next = parsed(await setup.start(runOf(rebuild), 'build', { base, returnedBy }));
    expect(setup.attachments.get(next.jobId)?.notes).toBe(
      'A check of this work corrected it, and then its setup or its tests failed. Its corrections were discarded:\n\nThe test command exited with code 1.\n\nnot ok 1 - greets',
    );
  });

  it('tells a retried build why the last attempt failed, beside what sent the work back', async () => {
    const setup = aSetup();
    const lastFailure =
      'The last attempt at this build failed, and its changes were discarded:\n\nThe test command exited with code 1.\n\nnot ok 1 - greets';
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    const first = parsed(await setup.start(runId));
    expect(setup.attachments.get(first.jobId)?.notes).toBeNull();
    setup.finish(first.jobId, testsFailed);
    const second = parsed(await setup.start(runId));
    expect(setup.attachments.get(second.jobId)?.notes).toBe(lastFailure);

    // Any finished job may be what sent the work back; here it is the first attempt's.
    setup.finish(second.jobId, testsFailed);
    const returnedBy = { kind: 'job', jobId: first.jobId } as const;
    const third = parsed(await setup.start(runId, 'build', { returnedBy }));
    expect(setup.attachments.get(third.jobId)?.notes).toBe(
      `The test command exited with code 1.\n\nnot ok 1 - greets\n\n${lastFailure}`,
    );
  });

  it('tells a retried QA stage nothing of its own last attempt', async () => {
    const setup = aSetup();
    const build = parsed(await setup.enter(setup.ready, 'build'));
    const runId = runOf(parsed(await setup.enter(build, 'qa')));
    const first = parsed(await setup.start(runId, 'qa'));
    setup.finish(first.jobId, {
      ...{ outcome: 'failed', reason: 'agent_failed', message: 'Example.' },
      ...{ change: null, test: null },
    });
    const second = parsed(await setup.start(runId, 'qa'));
    expect(second.jobId).not.toBe(first.jobId);
    expect(setup.attachments.get(second.jobId)?.notes).toBeNull();
  });

  it('refuses a ticket that is missing, or that no longer works on the run', async () => {
    const setup = aSetup();
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    expect(await setup.start(RunId.generate(setup.ids))).toMatchObject({
      error: { code: 'TicketMoved' },
    });
    const missing = { ticketId: TicketId.generate(setup.ids) };
    expect(await setup.start(runId, 'build', missing)).toMatchObject({
      error: { code: 'TicketNotFound' },
    });
    expect(setup.jobs.size).toBe(0);
  });
});

describe('what a job means for its ticket', () => {
  async function aFinishedJob(result: StageJobResult): Promise<StageJob> {
    const setup = aSetup();
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    return setup.finish(parsed(await setup.start(runId)).jobId, result);
  }
  const failedFor = (reason: RunFailureReason): StageJobResult => ({
    ...{ outcome: 'failed', reason, message: 'Example.', change: null, test: null },
  });
  const setupFailed = (reason: 'setup_failed' | 'setup_failed_on_change'): StageJobResult => ({
    ...{ outcome: 'failed', reason, message: 'The setup command failed.', test: null },
    change: reason === 'setup_failed' ? null : change,
    setup: {
      ...{ status: 'failed', exitCode: 1, durationMs: 900, outputTail: 'npm error EUSAGE\n' },
      refusedAddresses: [],
    },
  });
  const timedOut: StageJobResult = {
    ...{ outcome: 'failed', reason: 'tests_timed_out', message: 'Too long.', change: null },
    test: { status: 'timed_out', durationMs: 600_000, outputTail: '' },
  };

  it('passes a build only with a change, and QA without one', async () => {
    expect(stageVerdict(await aFinishedJob(built), 'build')).toEqual({ kind: 'passed', commit });
    const unchanged = await aFinishedJob({ outcome: 'succeeded', change: null, test: passed });
    expect(stageVerdict(unchanged, 'qa')).toEqual({ kind: 'passed', commit: null });
    expect(stageVerdict(unchanged, 'build')).toEqual({
      ...{ kind: 'failed', reason: 'empty_change', retryable: true },
    });
  });

  it('sends work back only when QA’s tests, or the setup of its change, failed', async () => {
    for (const result of [testsFailed, timedOut]) {
      const job = await aFinishedJob(result);
      expect(stageVerdict(job, 'qa')).toEqual({ kind: 'returned' });
      expect(stageVerdict(job, 'build')).toMatchObject({ kind: 'failed', retryable: true });
    }
    // A check's own change that cannot be set up is its doing; files it was given are not.
    const onChange = await aFinishedJob(setupFailed('setup_failed_on_change'));
    expect(stageVerdict(onChange, 'qa')).toEqual({ kind: 'returned' });
    expect(stageVerdict(onChange, 'build')).toMatchObject({ kind: 'failed', retryable: true });
    expect(stageVerdict(await aFinishedJob(setupFailed('setup_failed')), 'qa')).toEqual({
      ...{ kind: 'failed', reason: 'setup_failed', retryable: true },
    });
    expect(stageVerdict(await aFinishedJob(failedFor('agent_failed')), 'qa')).toEqual({
      ...{ kind: 'failed', reason: 'agent_failed', retryable: true },
    });
  });

  it('does not retry a failure another attempt would only repeat', async () => {
    const job = await aFinishedJob(failedFor('invalid_job'));
    expect(stageVerdict(job, 'build')).toMatchObject({ reason: 'invalid_job', retryable: false });
  });

  it('has no verdict on an open job, and fails one abandoned or without a result', async () => {
    const setup = aSetup();
    const runId = runOf(parsed(await setup.enter(setup.ready, 'build')));
    const queued = setup.jobs.get(parsed(await setup.start(runId)).jobId);
    if (queued?.status !== 'queued') {
      throw new Error('Expected a queued job.');
    }
    expect(stageVerdict(queued, 'build')).toBeUndefined();
    const { job } = abandonStageJob(queued, setup.clock, 'lease_expired');
    expect(stageVerdict(job, 'build')).toMatchObject({ reason: 'lease_expired', retryable: true });
    expect(stageNotes(job)).toBeNull();
    const done = await aFinishedJob(built);
    const old: StageJob = done.status === 'completed' ? { ...done, result: null } : done;
    expect(stageVerdict(old, 'build')).toMatchObject({ reason: 'no_result', retryable: true });
    expect([stageNotes(done), stageNotes(old)]).toEqual([null, null]);
  });

  it('notes only the message of a check that printed nothing, or never ran', async () => {
    expect(stageNotes(await aFinishedJob(timedOut))).toBe('Too long.');
    expect(stageNotes(await aFinishedJob(failedFor('agent_failed')))).toBe('Example.');
  });

  describe('in a build’s notes', () => {
    const heading = 'The last attempt at this build failed, and its changes were discarded:\n\n';
    const failedWith = (outputTail: string) =>
      aFinishedJob({
        ...{ outcome: 'failed', reason: 'tests_failed', message: 'Example.', change: null },
        test: { status: 'failed', exitCode: 1, durationMs: 5, outputTail },
      });

    it('counts only for a failure the next attempt can learn from', async () => {
      for (const reason of ['empty_change', 'secret_in_change', 'agent_failed'] as const) {
        const job = await aFinishedJob(failedFor(reason));
        expect(buildNotes(null, job), reason).toBe(`${heading}Example.`);
      }
      expect(buildNotes(null, await aFinishedJob(timedOut))).toBe(`${heading}Too long.`);
      expect(buildNotes(null, await aFinishedJob(setupFailed('setup_failed_on_change')))).toBe(
        `${heading}The setup command failed.\n\nnpm error EUSAGE`,
      );
      expect(buildNotes(null, await aFinishedJob(setupFailed('setup_failed')))).toBeNull();
      for (const reason of ['engine_unavailable', 'agent_crashed', 'agent_silent'] as const) {
        expect(buildNotes(null, await aFinishedJob(failedFor(reason))), reason).toBeNull();
      }
      expect(buildNotes('Greet in French.', await aFinishedJob(built))).toBe('Greet in French.');
      expect(buildNotes('Greet in French.', undefined)).toBe('Greet in French.');
      expect(buildNotes(null, undefined)).toBeNull();
    });

    it('is cut in the middle when it is too long, and never when it just fits', async () => {
      const fits = 'x'.repeat(maxStageNotesLength);
      expect(buildNotes(fits, undefined)).toBe(fits);
      const cut = buildNotes(`start${fits}end`, undefined);
      expect(cut).toHaveLength(maxStageNotesLength);
      expect(cut).toMatch(/^startx+\n\[cut\]\nx+end$/);
      // More of the end is kept, where a test run says what failed.
      expect(cut?.indexOf('\n[cut]\n')).toBe(6_664);
      const alone = buildNotes(null, await failedWith(`${fits}end`));
      expect(alone).toHaveLength(maxStageNotesLength);
      expect(alone?.startsWith(`${heading}Example.`)).toBe(true);
      expect(alone?.endsWith('xend')).toBe(true);
    });

    it('leaves each side at least half of the room, and more when the other is short', async () => {
      const long = 'x'.repeat(maxStageNotesLength);
      const both = buildNotes(`start${long}`, await failedWith(`${long}end`)) ?? '';
      expect(both).toHaveLength(maxStageNotesLength);
      expect(both.startsWith('startx')).toBe(true);
      expect(both.indexOf(`\n\n${heading}`)).toBe(9_999);
      expect(both.endsWith('xend')).toBe(true);

      const short = `${heading}Example.\n\nend`;
      const longComment = buildNotes(`start${long}`, await failedWith('end')) ?? '';
      expect(longComment).toHaveLength(maxStageNotesLength);
      expect(longComment.endsWith(`x\n\n${short}`)).toBe(true);

      const longOutput = buildNotes('Greet in French.', await failedWith(`${long}end`)) ?? '';
      expect(longOutput).toHaveLength(maxStageNotesLength);
      expect(longOutput.startsWith(`Greet in French.\n\n${heading}Example.`)).toBe(true);
    });
  });
});
