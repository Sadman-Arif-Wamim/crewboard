// The ticket pipeline on Temporal's time-skipping test server: no database, runner or Compose stack.
import { createInMemoryPipelines, createRecordingTracer } from '@crewboard/app/testing';
import type { StageJobResult } from '@crewboard/domain';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import {
  ActivityNotFoundError,
  WorkflowFailedError,
  type WorkflowHandle,
} from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PlannedStage } from '../pipelines/planned-stages.ts';
import type { PreparedPipeline } from '../pipelines/read-pipeline.ts';
import {
  aPipelineTicket,
  approveOn,
  requestChangesOn,
  type ScriptedDecision,
  built,
  buildStage,
  checked,
  commitOf,
  failedFor,
  qaStage,
  reviewStage,
  testsFailed,
  type TestBoard,
} from '../test-support/pipeline.ts';
import {
  createTimeSkippingEnvironment,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
  workflowTimeline,
} from '../test-support/temporal.ts';
import { reviewDecidedSignal, ticketPipeline, type ReviewDecision } from './ticket-pipeline.ts';

const hourMs = 3_600_000;
const weekMs = 7 * 24 * hourMs;

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  // The first run downloads the test server; later runs reuse the cached binary.
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

/** An empty in-memory board; the same IDs on every run. */
function aBoard(): TestBoard {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  return {
    ...createInMemoryPipelines(),
    clock,
    ids: createSeededIdGenerator(clock, createSeededRandom(32)),
    tracer: createRecordingTracer(),
  };
}

type Pipeline = ReturnType<typeof aPipelineTicket>;
type Handle = WorkflowHandle<typeof ticketPipeline>;

/**
 * Runs the pipeline to its end. Each of `decisions` is taken by the first review opened on its
 * commit. `strays` are signalled as the workflow starts: decisions on no review it opened.
 */
async function run(
  options: {
    readonly stages?: readonly PlannedStage[];
    readonly results?: readonly (StageJobResult | 'silent')[];
    readonly pipeline?: () => Promise<PreparedPipeline>;
    readonly input?: Partial<Pipeline['input']>;
    readonly strays?: readonly ReviewDecision[];
  },
  decisions: readonly ScriptedDecision[] = [],
  before: (pipeline: Pipeline) => Promise<unknown> = () => Promise.resolve(),
) {
  const pipeline = aPipelineTicket({
    client: env.client,
    board: aBoard(),
    stages: options.stages ?? [buildStage, qaStage, reviewStage],
    results: options.results ?? [],
    decisions,
    ...(options.pipeline === undefined ? {} : { readPipeline: options.pipeline }),
  });
  await before(pipeline);
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: pipeline.activities,
  });
  return worker.runUntil(async () => {
    const handle: Handle = await env.client.workflow.start(ticketPipeline, {
      taskQueue,
      workflowId: pipeline.workflowId,
      args: [{ ...pipeline.input, ...options.input }],
    });
    for (const stray of options.strays ?? []) {
      await handle.signal(reviewDecidedSignal, stray);
    }
    const outcome: unknown = await handle.result().catch((error: unknown) => error);
    return { pipeline, outcome, timeline: await workflowTimeline(handle) };
  });
}

/**
 * A build stage with a short timeout: the test server does not skip time while an activity is open,
 * so an attempt that never reports takes its timeout in real time.
 */
const shortStage = { ...buildStage, timeoutMs: 1_000 };

const approve = (n: number) => approveOn(commitOf(n));
const requestChanges = (n: number, comment?: string) => requestChangesOn(commitOf(n), comment);

describe('ticketPipeline', { timeout: 30_000 }, () => {
  it('builds, checks and waits for a person, then finishes the ticket on their approval', async () => {
    const { pipeline, outcome } = await run({ results: [built(commitOf(1)), checked] }, [
      approve(1),
    ]);

    expect(outcome).toEqual({ kind: 'done' });
    expect(pipeline.ticket()).toMatchObject({ status: 'Done', approvedBy: pipeline.reviewerId });
    expect(pipeline.events).toEqual([
      'TicketStarted',
      'StageJobQueued',
      'TicketSubmittedForQa',
      'StageJobQueued',
      'TicketPassedQa',
      'ReviewOpened',
      'ReviewDecided',
      'TicketApproved',
      'TicketDone',
    ]);
    const [build, qa] = pipeline.attempts;
    expect(build).toMatchObject({ base: { commit: commitOf(0xba5e), runId: null } });
    // QA starts from what the build pushed, on the build's branch.
    expect(qa).toMatchObject({ base: { commit: commitOf(1), runId: build?.runId } });
  });

  it('sends the ticket back to build with the QA job’s notes, then checks the new work', async () => {
    const { pipeline, outcome } = await run(
      { results: [built(commitOf(1)), testsFailed, built(commitOf(2)), checked] },
      [approve(2)],
    );

    expect(outcome).toEqual({ kind: 'done' });
    expect(pipeline.events).toContain('TicketFailedQa');
    const [, qaJob, rebuildJob, recheckJob] = [...pipeline.jobs.values()];
    expect(pipeline.attempts[2]).toMatchObject({
      ...{ stage: 'build', returnedBy: qaJob?.id },
      base: { commit: commitOf(1), runId: pipeline.attempts[0]?.runId },
    });
    expect(rebuildJob && pipeline.attachments.get(rebuildJob.id)?.notes).toBe(
      'The test command exited with code 1.\n\nnot ok 1',
    );
    expect(recheckJob && pipeline.attachments.get(recheckJob.id)?.notes).toBeNull();
    expect(pipeline.attempts[3]).toMatchObject({ stage: 'qa', returnedBy: null });
  });

  it('blocks the ticket when QA sends it back three times in a row', async () => {
    const { pipeline, outcome } = await run({
      results: [1, 2, 3].flatMap((n) => [built(commitOf(n)), testsFailed]),
    });

    const reason = 'The stage "qa" sent the ticket back 3 times in a row.';
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect(pipeline.ticket()).toMatchObject({ status: 'Blocked', reason });
    expect(pipeline.attempts).toHaveLength(6);
  });

  it('retries a failed stage with the pipeline’s waits, each attempt with a job of its own', async () => {
    const { pipeline, outcome } = await run(
      {
        stages: [buildStage, reviewStage],
        results: [failedFor('agent_failed'), failedFor('agent_failed'), built(commitOf(1))],
      },
      [approve(1)],
    );

    expect(outcome).toEqual({ kind: 'done' });
    const jobs = [...pipeline.jobs.values()];
    expect(jobs.map((job) => job.attempt)).toEqual([1, 2, 3]);
    expect(new Set(jobs.map((job) => job.runId)).size).toBe(1);
  });

  it('blocks the ticket once a stage has used all its attempts', async () => {
    const { pipeline, outcome, timeline } = await run({
      results: Array.from({ length: 3 }, () => failedFor('agent_failed')),
    });

    expect(outcome).toEqual({
      kind: 'blocked',
      reason:
        'The build stage failed 3 times, the last time because its agent could not do the work.',
    });
    expect(pipeline.attempts).toHaveLength(3);
    // The waits before the second and third attempts: 10 and 20 seconds.
    expect(timeline.durationMs).toBeGreaterThanOrEqual(30_000);
  });

  it('does not retry a failure that another attempt would only repeat', async () => {
    const { pipeline, outcome } = await run({ results: [failedFor('invalid_job')] });

    const reason = 'The build stage failed because the runner could not read the job.';
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect(pipeline.attempts).toHaveLength(1);
  });

  it('abandons an attempt whose runner never reports, and a late report changes nothing', async () => {
    const { pipeline, outcome, timeline } = await run(
      { stages: [shortStage, reviewStage], results: ['silent', built(commitOf(1))] },
      [approve(1)],
    );

    expect(outcome).toEqual({ kind: 'done' });
    expect(timeline.durationMs).toBeGreaterThanOrEqual(shortStage.timeoutMs);
    const [first, second] = [...pipeline.jobs.values()];
    expect(first).toMatchObject({ status: 'abandoned', reason: 'superseded' });
    expect(second).toMatchObject({ status: 'completed', attempt: 2 });
    // Both tokens name attempts that have ended, so neither can complete anything again.
    for (const job of [first, second]) {
      await expect(
        job === undefined ? undefined : pipeline.reportJob(job.id),
      ).rejects.toBeInstanceOf(ActivityNotFoundError);
    }
  });

  it('blocks the ticket, with no job left open, when every attempt runs out of time', async () => {
    const { pipeline, outcome } = await run({
      stages: [shortStage, reviewStage],
      results: ['silent', 'silent', 'silent'],
    });

    const reason = 'The build stage did not finish in time.';
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect([...pipeline.jobs.values()].map((job) => job.status)).toEqual([
      'abandoned',
      'abandoned',
      'abandoned',
    ]);
  });

  it('blocks the ticket when nobody decides before the deadline', async () => {
    const { pipeline, outcome, timeline } = await run({ results: [built(commitOf(1)), checked] });

    const reason = 'Nobody decided on the stage "review" before its deadline.';
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect(pipeline.ticket()).toMatchObject({ status: 'Blocked', reason });
    expect(timeline.firedTimersMs).toEqual([weekMs]);
  });

  it('closes the review of a ticket blocked at its deadline', async () => {
    const { pipeline } = await run({ results: [built(commitOf(1)), checked] });

    expect([...pipeline.reviews.values()].map((review) => review.status)).toEqual(['closed']);
  });

  it('opens a review of the work since it left main, on the run that made it', async () => {
    const { pipeline } = await run({ results: [built(commitOf(1)), checked] }, [approve(1)]);

    expect([...pipeline.reviews.values()]).toEqual([
      expect.objectContaining({
        ...{ stage: 'review', status: 'decided', runId: pipeline.attempts[0]?.runId },
        ...{ commit: commitOf(1), baseCommit: commitOf(0xba5e) },
      }),
    ]);
  });

  it('ignores a decision on another review, on other work, or by nobody', async () => {
    const { outcome } = await run(
      {
        results: [built(commitOf(1)), checked],
        strays: [
          {
            reviewId: '01900000-0000-7000-8000-000000000999',
            decision: 'approved',
            reviewerId: '01900000-0000-7000-8000-000000000998',
          },
        ],
      },
      [approve(9), { ...approve(1), reviewerId: 'not-a-user' }],
    );
    expect(outcome).toMatchObject({ kind: 'blocked' });
  });

  it('builds again with the person’s comment when they ask for changes', async () => {
    const { pipeline, outcome } = await run(
      { results: [built(commitOf(1)), checked, built(commitOf(2)), checked] },
      [requestChanges(1, 'Greet in French too.'), approve(2)],
    );
    expect(outcome).toEqual({ kind: 'done' });
    expect(pipeline.events).toContain('TicketChangesRequested');
    expect(pipeline.attempts.map((attempt) => attempt.stage)).toEqual([
      'build',
      'qa',
      'build',
      'qa',
    ]);
    const [, , rebuildJob] = [...pipeline.jobs.values()];
    expect(rebuildJob && pipeline.attachments.get(rebuildJob.id)?.notes).toBe(
      'A person reviewed the work and asked for changes:\n\nGreet in French too.',
    );
    const reviews = [...pipeline.reviews.values()];
    expect(reviews.map((review) => review.commit)).toEqual([commitOf(1), commitOf(2)]);
    const [, , rebuild, recheck] = pipeline.attempts;
    expect(rebuild).toMatchObject({ returnedBy: null, changesRequestedIn: reviews[0]?.id });
    expect(recheck?.changesRequestedIn).toBeUndefined();
    expect(reviews.map((review) => review.baseCommit)).toEqual([
      commitOf(0xba5e),
      commitOf(0xba5e),
    ]);
  });

  it('blocks a ticket sent back with no build stage to go to', async () => {
    const { outcome } = await run({ stages: [reviewStage, buildStage] }, [requestChanges(0xba5e)]);
    expect(outcome).toEqual({
      kind: 'blocked',
      reason: 'The stage "review" sent the ticket back, but no stage before it builds.',
    });
  });

  it('passes through review to finish a pipeline that ends with an agent’s stage', async () => {
    const { pipeline, outcome } = await run(
      { stages: [reviewStage, buildStage], results: [built(commitOf(1))] },
      [approve(0xba5e)],
    );
    expect(outcome).toEqual({ kind: 'done' });
    expect(pipeline.events.slice(-3)).toEqual([
      'TicketSubmittedForReview',
      'TicketApproved',
      'TicketDone',
    ]);
  });

  it('blocks a ticket whose pipeline file is invalid, before any work', async () => {
    const reason = 'Example: version must be 1.';
    const { pipeline, outcome } = await run({
      pipeline: () => Promise.resolve({ kind: 'invalid', reason }),
    });
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect(pipeline.events).toEqual(['TicketBlocked']);
  });

  it('blocks a ticket whose repository cannot be read for an hour', async () => {
    const { outcome, timeline } = await run({
      pipeline: () => Promise.reject(new Error('example git failure')),
    });
    expect(outcome).toEqual({
      kind: 'blocked',
      reason: 'crewboard could not read the project’s repository.',
    });
    expect(timeline.durationMs).toBeGreaterThan(hourMs / 2);
  });

  it('leaves alone a ticket that something else moved', async () => {
    const { pipeline, outcome } = await run({}, [], (moved) => moved.blockByHand());
    expect(outcome).toEqual({ kind: 'stopped', code: 'TicketMoved' });
    expect(pipeline.ticket()).toMatchObject({ reason: 'Stopped by hand.' });
    expect(pipeline.attempts).toEqual([]);
  });

  it('fails at once on an input that does not parse', async () => {
    const { pipeline, outcome } = await run({
      input: { ticketId: 'not-an-id' as Pipeline['input']['ticketId'] },
    });
    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    expect((outcome as WorkflowFailedError).cause).toMatchObject({ type: 'InvalidId' });
    expect(pipeline.events).toEqual([]);
  });
});
