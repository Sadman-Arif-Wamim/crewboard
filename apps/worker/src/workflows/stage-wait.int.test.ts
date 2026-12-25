// The end of a stage's wait for runners. The test server does not skip time while an activity is
// open, so these waits are short and real; and it never skips any again once a workflow has given up
// an open activity, so these tests have a server of their own.
import { createInMemoryPipelines, createRecordingTracer } from '@crewboard/app/testing';
import type { StageJobResult } from '@crewboard/domain';
import { createIdGenerator } from '@crewboard/kernel';
import { systemClock } from '@crewboard/kernel/system';
import { createSeededRandom } from '@crewboard/kernel/testing';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PlannedAgentStage } from '../pipelines/planned-stages.ts';
import {
  aPipelineTicket,
  approveOn,
  built,
  buildStage,
  commitOf,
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

/** Runs a pipeline of `stage` and a review, whose one job a runner ends after `taken.afterMs`, if any does. */
async function run(
  stage: PlannedAgentStage,
  taken?: { readonly afterMs: number; readonly result: StageJobResult },
) {
  const pipeline = aPipelineTicket({
    client: env.client,
    board: {
      ...createInMemoryPipelines(),
      clock: systemClock,
      ids: createIdGenerator(systemClock, createSeededRandom(32)),
      tracer: createRecordingTracer(),
    },
    stages: [stage, reviewStage],
    results: ['silent'],
    decisions: [approveOn(commitOf(1))],
  });
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: pipeline.activities,
  });
  const outcome = await worker.runUntil(async () => {
    const handle = await env.client.workflow.start(ticketPipeline, {
      taskQueue,
      workflowId: pipeline.workflowId,
      args: [pipeline.input],
    });
    if (taken !== undefined) {
      await expect.poll(() => pipeline.jobs.size, { timeout: 10_000 }).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, taken.afterMs));
      await pipeline.endFirstJob(taken.result);
    }
    return handle.result();
  });
  return { pipeline, outcome };
}

describe('the wait for a runner', { timeout: 30_000 }, () => {
  it('does not use up the time of the stage', async () => {
    const { pipeline, outcome } = await run(
      { ...buildStage, timeoutMs: 1, waitMs: 60_000 },
      { afterMs: 500, result: built(commitOf(1)) },
    );

    expect(outcome).toEqual({ kind: 'done' });
    expect([...pipeline.jobs.values()].map((job) => job.status)).toEqual(['completed']);
  });

  it('ends by blocking the ticket, with no job left open', async () => {
    const { pipeline, outcome } = await run({ ...buildStage, waitMs: 1_500 });

    const reason = 'No runner took the build stage’s work within the time it may wait.';
    expect(outcome).toEqual({ kind: 'blocked', reason });
    expect(pipeline.ticket()).toMatchObject({ status: 'Blocked', reason });
    expect([...pipeline.jobs.values()].map((job) => job.status)).toEqual(['abandoned']);
  });
});
