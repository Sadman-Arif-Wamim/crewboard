import {
  simulatedEngine,
  claimStageJob,
  completeStageJob,
  createTicket,
  markReady,
  parseCommitId,
  parseLeaseDuration,
  type CommitId,
} from '@crewboard/domain';
import {
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  TicketId,
  UserId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';
import type { MainBranch, MergeOutcome, MergeWork } from './merge-ports.ts';
import {
  giveUpMerge,
  mergeTicket,
  startAttemptAfterConflict,
  type MergeTicketInput,
} from './merge-ticket.ts';
import { blockTicket, enterStage, type TicketPosition } from './move-ticket.ts';
import { startStageAttempt } from './stage-attempts.ts';
import { createInMemoryPipelines } from './test-support.ts';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = createManualCancellation().signal;

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commitOf = (digits: string): CommitId => parsed(parseCommitId(digits.padEnd(40, '0')));
const [base, work, merge, mainNow] = ['ba5e', 'c0ffee', '3e46e', 'a11'].map(commitOf) as [
  CommitId,
  CommitId,
  CommitId,
  CommitId,
];
const merged: MergeOutcome = { kind: 'merged', mergeCommit: merge };
const conflicted: MergeOutcome = {
  ...{ kind: 'conflicted', mainCommit: mainNow, summary: 'Conflicts in a.txt.' },
};

/** A ticket a person has reviewed, whose build run pushed `work`, and a `main` to merge it into. */
async function anApprovedTicket(last: 'build' | 'qa' | 'human' = 'human') {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(35));
  const tracer = createRecordingTracer();
  const pipelines = createInMemoryPipelines();
  const asked: MergeWork[] = [];
  const main = { outcome: merged, found: undefined as CommitId | undefined };
  const mainBranch: MainBranch = {
    merge: (request) => {
      asked.push(request);
      return Promise.resolve(main.outcome);
    },
    findMerge: () => Promise.resolve(main.found),
  };
  const deps = {
    ...{ clock, ids, tracer, store: pipelines.store },
    ...{ merges: pipelines.mergeStore, main: mainBranch },
  };
  const [orgId, projectId] = [OrgId.generate(ids), ProjectId.generate(ids)];
  const approvedBy = UserId.generate(ids);
  const draft = createTicket(deps, {
    ...{ projectId, createdBy: approvedBy, title: 'Add a greeting', description: '' },
    lane: 'backend',
  });
  const { ticket } = parsed(markReady(deps, { ...parsed(draft).ticket, key: exampleTicketKey() }));
  pipelines.tickets.set(ticket.id, ticket);
  const at = { projectId, ticketId: ticket.id, traceId };
  const taskToken = new Uint8Array([7]);

  const runIn = (position: TicketPosition): RunId => {
    if (position.runId === null) {
      throw new Error('Expected a run.');
    }
    return position.runId;
  };
  /** A build job of the ticket's current run, which ends with `commit`. */
  const build = async (position: TicketPosition, commit: CommitId, stage = 'build') => {
    const runId = runIn(position);
    const { jobId } = parsed(
      await startStageAttempt(deps, {
        ...{ ...at, orgId, runId, stage, role: 'build', taskToken, returnedBy: null },
        base: { commit: base, runId: null },
      }),
    );
    const queued = pipelines.jobs.get(jobId);
    if (queued === undefined) {
      throw new Error('Expected the job.');
    }
    const holder = RunnerId.generate(ids);
    const durationMs = parsed(parseLeaseDuration(30_000));
    const { job } = parsed(
      claimStageJob(queued, deps, { runner: holder, engine: simulatedEngine, durationMs }),
    );
    const { fencingToken } = job.lease;
    const change = { commit, diff: { filesChanged: 1, insertions: 1, deletions: 0 } };
    const result = { outcome: 'succeeded', change, test: { status: 'not_configured' } } as const;
    const done = parsed(completeStageJob(job, clock, { holder, fencingToken, result }));
    pipelines.jobs.set(jobId, done.job);
    return { runId, commit };
  };

  const ready: TicketPosition = { status: 'Ready', runId: null };
  const enter = async (from: TicketPosition, role: 'build' | 'qa' | 'human') =>
    parsed(await enterStage(deps, { ...at, from, role, sentBack: false }));
  const building = await enter(ready, 'build');
  const approved = await build(building, work);
  const from = last === 'build' ? building : await enter(building, last);
  const input: MergeTicketInput = { ...at, orgId, from, approved, approvedBy };
  pipelines.events.length = 0;
  return {
    ...pipelines,
    ...{ deps, ids, tracer, at, orgId, projectId, asked, main, input, build, enter, taskToken },
    status: () => pipelines.tickets.get(ticket.id)?.status,
    mergeIt: (more: Partial<MergeTicketInput> = {}) =>
      mergeTicket(deps, { ...input, ...more }, signal),
    giveUp: () => giveUpMerge(deps, { ...input, reason: 'Out of attempts.' }, signal),
  };
}

describe('mergeTicket', () => {
  it('merges the approved commit, records the merge and finishes the ticket on the approval', async () => {
    const setup = await anApprovedTicket();
    expect(parsed(await setup.mergeIt())).toEqual({ kind: 'merged', mergeCommit: merge });

    const { orgId, projectId, input } = setup;
    const { ticketId, approved, approvedBy } = input;
    const ticketName = { key: 'EXAMPLE-1', title: 'Add a greeting' };
    expect(setup.asked).toEqual([{ orgId, projectId, ticketId, ...approved, ticketName }]);
    expect(setup.merges.get(approved.runId)).toEqual({
      ...{ ...approved, projectId, ticketId, outcome: merged },
      decidedAtEpochMs: setup.deps.clock.nowEpochMs(),
    });
    expect(setup.tickets.get(ticketId)).toMatchObject({ status: 'Done', approvedBy });
    expect(setup.events).toEqual(['TicketMerged', 'TicketApproved', 'TicketDone']);
    expect(setup.tracer.spans.at(-1)?.name).toBe('app.mergeTicket');
  });

  it('answers a repeat with the first merge, without merging again', async () => {
    const setup = await anApprovedTicket();
    const first = parsed(await setup.mergeIt());
    setup.events.length = 0;
    expect(parsed(await setup.mergeIt())).toEqual(first);
    expect(setup.asked).toHaveLength(1);
    expect(setup.events).toEqual([]);
  });

  it.each([
    ['qa', 'TicketPassedQa'],
    ['build', 'TicketSubmittedForReview'],
  ] as const)('passes through review when the last stage was %s', async (last, passed) => {
    const setup = await anApprovedTicket(last);
    parsed(await setup.mergeIt());
    expect(setup.events).toEqual([passed, 'TicketMerged', 'TicketApproved', 'TicketDone']);
  });

  it('sends a conflict back to a new build run, and answers a repeat the same', async () => {
    const setup = await anApprovedTicket();
    setup.main.outcome = conflicted;
    const report = parsed(await setup.mergeIt());
    expect(report).toMatchObject({
      ...{ kind: 'conflicted', mainCommit: mainNow },
      at: { status: 'InProgress' },
    });
    expect(setup.events).toEqual(['TicketMergeConflicted']);
    expect(setup.tickets.get(setup.input.ticketId)).not.toMatchObject({
      runId: setup.input.approved.runId,
    });
    expect(parsed(await setup.mergeIt())).toEqual(report);
    expect(setup.asked).toHaveLength(1);

    parsed(await blockTicket(setup.deps, { ...setup.at, reason: 'Stopped by hand.' }));
    expect(await setup.mergeIt()).toMatchObject({ error: { code: 'TicketMoved' } });
  });

  it('waits its turn while another merge holds the repository', async () => {
    const setup = await anApprovedTicket();
    setup.lockedRepositories.add(setup.projectId);
    expect(parsed(await setup.mergeIt())).toEqual({ kind: 'busy' });
    expect(parsed(await setup.giveUp())).toEqual({ kind: 'busy' });
    expect([setup.status(), setup.asked, setup.events]).toEqual(['InReview', [], []]);
  });

  it('refuses a run the ticket has newer work than, before git runs', async () => {
    const setup = await anApprovedTicket();
    const resumed = await setup.enter(setup.input.from, 'build');
    const newer = await setup.build(resumed, commitOf('2'));
    const from = await setup.enter(resumed, 'human');
    expect(await setup.mergeIt({ from })).toEqual({
      ok: false,
      error: {
        code: 'RunSuperseded',
        message: 'The ticket has newer work than the run asking to merge.',
      },
    });
    expect(setup.asked).toEqual([]);
    expect(parsed(await setup.mergeIt({ from, approved: newer }))).toMatchObject({
      kind: 'merged',
    });
  });

  it('refuses another commit than the run’s last, before and after the run is merged', async () => {
    const setup = await anApprovedTicket();
    const approved = { ...setup.input.approved, commit: commitOf('bad') };
    expect(await setup.mergeIt({ approved })).toMatchObject({ error: { code: 'RunSuperseded' } });
    expect(setup.asked).toEqual([]);
    parsed(await setup.mergeIt());
    expect(await setup.mergeIt({ approved })).toMatchObject({ error: { code: 'RunSuperseded' } });
  });

  it('refuses to answer one ticket with another’s merge', async () => {
    const setup = await anApprovedTicket();
    parsed(await setup.mergeIt());
    const other = anotherTicket(setup);
    setup.tickets.set(other.id, other);
    expect(await setup.mergeIt({ ticketId: other.id })).toMatchObject({
      error: { code: 'RunSuperseded' },
    });
  });

  it('refuses a ticket that is missing, has no work, or that something else moved', async () => {
    const setup = await anApprovedTicket();
    const ticketId = TicketId.generate(setup.ids);
    expect(await setup.mergeIt({ ticketId })).toMatchObject({ error: { code: 'TicketNotFound' } });
    const jobs = [...setup.jobs];
    setup.jobs.clear();
    expect(await setup.mergeIt()).toMatchObject({ error: { code: 'RunSuperseded' } });
    for (const [id, job] of jobs) {
      setup.jobs.set(id, job);
    }
    parsed(await blockTicket(setup.deps, { ...setup.at, reason: 'Stopped by hand.' }));
    expect(await setup.mergeIt()).toMatchObject({ error: { code: 'TicketMoved' } });
    parsed(await setup.giveUp());
    expect(setup.asked).toEqual([]);
  });

  it('changes nothing when git fails, so the next attempt starts again', async () => {
    const setup = await anApprovedTicket();
    const fault = new Error('example git failure');
    const main = { ...setup.deps.main, merge: () => Promise.reject(fault) };
    await expect(mergeTicket({ ...setup.deps, main }, setup.input, signal)).rejects.toBe(fault);
    expect([setup.status(), setup.merges.size, setup.events]).toEqual(['InReview', 0, []]);
  });
});

/** Another ready ticket of the same project. */
function anotherTicket(setup: Awaited<ReturnType<typeof anApprovedTicket>>) {
  const draft = createTicket(setup.deps, {
    ...{ projectId: setup.projectId, createdBy: setup.input.approvedBy, title: 'Another' },
    ...{ description: '', lane: 'backend' },
  });
  return parsed(markReady(setup.deps, { ...parsed(draft).ticket, key: exampleTicketKey(2) }))
    .ticket;
}

describe('giveUpMerge', () => {
  it('blocks the ticket when its work is not on main, and answers a repeat the same', async () => {
    const setup = await anApprovedTicket();
    expect(parsed(await setup.giveUp())).toEqual({ kind: 'blocked' });
    expect(setup.tickets.get(setup.input.ticketId)).toMatchObject({
      ...{ status: 'Blocked', reason: 'Out of attempts.' },
    });
    setup.events.length = 0;
    expect(parsed(await setup.giveUp())).toEqual({ kind: 'blocked' });
    expect(setup.events).toEqual([]);
    expect(setup.asked).toEqual([]);
    expect(setup.tracer.spans.at(-1)?.name).toBe('app.giveUpMerge');
  });

  it('finishes the ticket when an attempt had moved main without recording it', async () => {
    const setup = await anApprovedTicket('qa');
    setup.main.found = merge;
    expect(parsed(await setup.giveUp())).toEqual({ kind: 'merged', mergeCommit: merge });
    expect(setup.status()).toBe('Done');
    expect(setup.merges.get(setup.input.approved.runId)?.outcome).toEqual(merged);
    expect(parsed(await setup.giveUp())).toEqual({ kind: 'merged', mergeCommit: merge });
  });

  it('refuses a ticket that something else moved on', async () => {
    const setup = await anApprovedTicket();
    await setup.enter(setup.input.from, 'build');
    expect(await setup.giveUp()).toMatchObject({ error: { code: 'TicketMoved' } });
    expect(setup.status()).toBe('InProgress');
  });

  it('refuses an empty reason', async () => {
    const setup = await anApprovedTicket();
    expect(await giveUpMerge(setup.deps, { ...setup.input, reason: '\n' }, signal)).toMatchObject({
      error: { code: 'BlockReasonRequired' },
    });
  });
});

describe('startAttemptAfterConflict', () => {
  it('gives the next build what conflicted, and nothing for a run that did not', async () => {
    const setup = await anApprovedTicket();
    setup.main.outcome = conflicted;
    const report = parsed(await setup.mergeIt());
    if (report.kind !== 'conflicted' || report.at.runId === null) {
      throw new Error('Expected a conflict.');
    }
    const { runId } = report.at;
    const start = async (conflictedRun: RunId) => {
      const started = parsed(
        await startAttemptAfterConflict(setup.deps, {
          ...{ ...setup.at, orgId: setup.orgId, runId, stage: 'build', role: 'build' },
          ...{ base: { commit: mainNow, runId: null }, taskToken: setup.taskToken, conflictedRun },
        }),
      );
      return { job: setup.jobs.get(started.jobId), notes: setup.attachments.get(started.jobId) };
    };
    const { job, notes } = await start(setup.input.approved.runId);
    expect(job).toMatchObject({ runId, baseCommit: mainNow, baseRunId: null, attempt: 1 });
    expect(notes?.notes).toBe('Conflicts in a.txt.');
    expect(setup.tracer.spans.at(-1)?.name).toBe('app.startAttemptAfterConflict');
    expect((await start(RunId.generate(setup.ids))).notes?.notes).toBeNull();
  });

  it('gives no notes for a run that was merged', async () => {
    const setup = await anApprovedTicket('build');
    const { runId } = setup.input.approved;
    setup.merges.set(runId, {
      ...{ ...setup.input.approved, projectId: setup.projectId, ticketId: setup.input.ticketId },
      ...{ outcome: merged, decidedAtEpochMs: 0 },
    });
    const started = parsed(
      await startAttemptAfterConflict(setup.deps, {
        ...{ ...setup.at, orgId: setup.orgId, runId, stage: 'polish', role: 'build' },
        ...{ base: { commit: work, runId }, taskToken: setup.taskToken, conflictedRun: runId },
      }),
    );
    expect(setup.attachments.get(started.jobId)?.notes).toBeNull();
  });
});
