// The merge stage of the ticket pipeline on Temporal's time-skipping test server, with a `main` that
// answers as each test scripts it: merge-commit.int.test.ts merges in real repositories.
import type { MainBranch, MergeOutcome } from '@crewboard/app';
import { createInMemoryPipelines, createRecordingTracer } from '@crewboard/app/testing';
import type { CommitId, StageJobResult } from '@crewboard/domain';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PlannedStage } from '../pipelines/planned-stages.ts';
import { ApprovedCommitMissing } from '../repositories/merge-commit.ts';
import {
  aPipelineTicket,
  approveOn,
  built,
  buildStage,
  commitOf,
  mergeStage,
  reviewStage,
} from '../test-support/pipeline.ts';
import {
  createTimeSkippingEnvironment,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { ticketPipeline } from './ticket-pipeline.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

/** Runs the pipeline to its end. A person approves each commit in `approvals` at the review. */
async function run(
  options: {
    readonly stages: readonly PlannedStage[];
    readonly results?: readonly StageJobResult[];
    readonly main?: MainBranch;
  },
  approvals: readonly CommitId[],
) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const pipeline = aPipelineTicket({
    client: env.client,
    board: {
      ...createInMemoryPipelines(),
      clock,
      ids: createSeededIdGenerator(clock, createSeededRandom(35)),
      tracer: createRecordingTracer(),
    },
    ...{ results: [], ...options },
    decisions: approvals.map(approveOn),
  });
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: pipeline.activities,
  });
  return worker.runUntil(async () => {
    const handle = await env.client.workflow.start(ticketPipeline, {
      taskQueue,
      workflowId: pipeline.workflowId,
      args: [pipeline.input],
    });
    return { pipeline, outcome: await handle.result() };
  });
}

describe('the merge stage', { timeout: 30_000 }, () => {
  const mergeCommit = commitOf(0x3e46e);
  const merged = { kind: 'merged', mergeCommit } as const;
  const conflicted: Extract<MergeOutcome, { readonly kind: 'conflicted' }> = {
    ...{ kind: 'conflicted', mainCommit: commitOf(0xa11), summary: 'Conflicts in a.txt.' },
  };
  const stages = [buildStage, reviewStage, mergeStage];

  /** A main whose merges end as scripted, in order, and which then holds `found`. */
  function aMain(outcomes: readonly (MergeOutcome | Error)[], found = false) {
    const script = [...outcomes];
    const asked: string[] = [];
    const main: MainBranch = {
      merge: ({ commit }) => {
        asked.push(commit);
        const outcome = script.shift() ?? new Error('The test scripted no outcome.');
        return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
      },
      findMerge: () => Promise.resolve(found ? mergeCommit : undefined),
    };
    return { main, asked };
  }

  it('merges the commit the person approved, then finishes the ticket', async () => {
    const { main, asked } = aMain([merged]);
    const { pipeline, outcome } = await run({ stages, main, results: [built(commitOf(1))] }, [
      commitOf(1),
    ]);
    expect(outcome).toEqual({ kind: 'done' });
    expect(asked).toEqual([commitOf(1)]);
    expect(pipeline.ticket()).toMatchObject({ status: 'Done', approvedBy: pipeline.reviewerId });
    expect(pipeline.events.slice(-3)).toEqual(['TicketMerged', 'TicketApproved', 'TicketDone']);
  });

  it('builds again from the main it conflicted with, and needs a new approval', async () => {
    const { main, asked } = aMain([conflicted, merged]);
    const { pipeline, outcome } = await run(
      { stages, main, results: [built(commitOf(1)), built(commitOf(2))] },
      [commitOf(1), commitOf(2)],
    );
    expect(outcome).toEqual({ kind: 'done' });
    expect(asked).toEqual([commitOf(1), commitOf(2)]);
    const [first, second] = pipeline.attempts;
    expect(second).toMatchObject({
      ...{ stage: 'build', returnedBy: null, conflictedRun: first?.runId },
      base: { commit: conflicted.mainCommit, runId: null },
    });
    expect(second?.runId).not.toBe(first?.runId);
    const [, rebuild] = [...pipeline.jobs.values()];
    expect(rebuild && pipeline.attachments.get(rebuild.id)?.notes).toBe(conflicted.summary);
    // The second review's diff runs from the main the work conflicted with.
    expect([...pipeline.reviews.values()].map((review) => review.baseCommit)).toEqual([
      commitOf(0xba5e),
      conflicted.mainCommit,
    ]);
  });

  it('waits for a person after a conflict, whoever approved the work before', async () => {
    const { main, asked } = aMain([conflicted]);
    const { outcome } = await run(
      { stages, main, results: [built(commitOf(1)), built(commitOf(2))] },
      [commitOf(1), commitOf(1)],
    );
    expect(outcome).toEqual({
      kind: 'blocked',
      reason: 'Nobody decided on the stage "review" before its deadline.',
    });
    expect(asked).toEqual([commitOf(1)]);
  });

  it('never merges work that changed after the approval', async () => {
    const { main, asked } = aMain([]);
    const polish = { ...buildStage, name: 'polish' };
    const { outcome } = await run(
      {
        stages: [buildStage, reviewStage, polish, mergeStage],
        ...{ main, results: [built(commitOf(1)), built(commitOf(2))] },
      },
      [commitOf(1)],
    );
    expect(outcome).toEqual({
      kind: 'blocked',
      reason: 'The work changed after a person approved it, so the stage "merge" did not merge it.',
    });
    expect(asked).toEqual([]);
  });

  it('blocks a ticket that has no change to merge', async () => {
    const { outcome } = await run({ stages: [reviewStage, mergeStage] }, [commitOf(0xba5e)]);
    expect(outcome).toEqual({
      ...{ kind: 'blocked', reason: 'The stage "merge" has no change to merge.' },
    });
  });

  it('retries a fault with the stage’s attempts', async () => {
    const { main, asked } = aMain([new Error('example git failure'), merged]);
    const { outcome } = await run({ stages, main, results: [built(commitOf(1))] }, [commitOf(1)]);
    expect(outcome).toEqual({ kind: 'done' });
    expect(asked).toEqual([commitOf(1), commitOf(1)]);
  });

  it('blocks the ticket when its attempts are used up and main never took the work', async () => {
    const { main, asked } = aMain([]);
    const { pipeline, outcome } = await run({ stages, main, results: [built(commitOf(1))] }, [
      commitOf(1),
    ]);
    const reason = 'The stage "merge" could not merge the approved work into main.';
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect(pipeline.ticket()).toMatchObject({ status: 'Blocked', reason });
    expect(asked).toHaveLength(mergeStage.retry.maxAttempts);
  });

  it('finishes the ticket when a failed attempt had moved main after all', async () => {
    const { main } = aMain([], true);
    const { pipeline, outcome } = await run({ stages, main, results: [built(commitOf(1))] }, [
      commitOf(1),
    ]);
    expect(outcome).toEqual({ kind: 'done' });
    expect(pipeline.ticket()).toMatchObject({ status: 'Done' });
  });

  it('says so, without another attempt, when the approved commit is gone', async () => {
    const { main, asked } = aMain([new ApprovedCommitMissing()]);
    const { outcome } = await run({ stages, main, results: [built(commitOf(1))] }, [commitOf(1)]);
    expect(outcome).toEqual({
      kind: 'blocked',
      reason: 'The stage "merge" failed: the repository does not hold the approved commit.',
    });
    expect(asked).toHaveLength(1);
  });
});
