import { setTimeout as delay } from 'node:timers/promises';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createExampleActivities,
  type ExampleActivityDeps,
} from './activities/example-activities.ts';
import {
  createTimeSkippingEnvironment,
  exampleTicketId,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from './test-support/temporal.ts';
import { examplePipeline } from './workflows/example-pipeline.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

/** A stage that runs until the test releases it, or until Temporal aborts it. */
function heldStage() {
  let markStarted = (): void => undefined;
  let release = (): void => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = { finished: false, aborted: false };
  const performStage: ExampleActivityDeps['performStage'] = async (request, signal) => {
    markStarted();
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => {
        resolve();
      });
    });
    await Promise.race([released, aborted]);
    if (signal.aborted) {
      seen.aborted = true;
      throw new Error('example stage stopped by cancellation');
    }
    seen.finished = true;
    return { stage: request.stage, outcome: 'passed' };
  };
  return { performStage, started, release, seen };
}

async function startHeldPipeline(stage: ReturnType<typeof heldStage>, shutdownGraceTimeMs: number) {
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: createExampleActivities({ performStage: stage.performStage }),
    shutdownGraceTime: shutdownGraceTimeMs,
  });
  const running = worker.run();
  const handle = await env.client.workflow.start(examplePipeline, {
    taskQueue,
    workflowId: uniqueTaskQueue(),
    args: [{ ticketId: exampleTicketId }],
  });
  await stage.started;
  return { worker, running, handle };
}

describe('worker shutdown', () => {
  it('lets an in-flight activity finish before the worker stops', async () => {
    const stage = heldStage();
    const { worker, running, handle } = await startHeldPipeline(stage, 60_000);

    worker.shutdown();
    let stopped = false;
    void running.then(() => {
      stopped = true;
    });
    // Real time on purpose: the worker must still be waiting for the activity after a while.
    await delay(500);
    // STOPPING, or DRAINING once workflow tasks are drained: either way, still waiting on the activity.
    expect(['STOPPING', 'DRAINING']).toContain(worker.getState());
    expect(stopped).toBe(false);

    stage.release();
    await running;

    expect(stage.seen).toEqual({ finished: true, aborted: false });
    const events = (await handle.fetchHistory()).events ?? [];
    expect(events.some((event) => event.activityTaskCompletedEventAttributes)).toBe(true);
    await handle.terminate('test finished');
  });

  it('cancels an activity that outlives the shutdown grace time', async () => {
    const stage = heldStage();
    const { worker, running, handle } = await startHeldPipeline(stage, 200);

    worker.shutdown();
    await running;

    expect(stage.seen).toEqual({ finished: false, aborted: true });
    await handle.terminate('test finished');
  });
});
