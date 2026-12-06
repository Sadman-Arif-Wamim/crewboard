import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import { createExampleActivities } from '../activities/example-activities.ts';
import {
  createTimeSkippingEnvironment,
  exampleTicketId,
  type History,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { approveSignal, examplePipeline } from './example-pipeline.ts';

const changedWorkflowsPath = fileURLToPath(
  new URL('../test-support/changed-workflows/index.ts', import.meta.url),
);

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;
let approvedHistory: History;
let expiredHistory: History;

/** Runs the pipeline to completion with a real worker and returns its recorded history. */
async function recordHistory(approve: boolean): Promise<History> {
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: createExampleActivities({
      performStage: (request) => Promise.resolve({ stage: request.stage, outcome: 'passed' }),
    }),
  });
  return worker.runUntil(async () => {
    const handle = await env.client.workflow.start(examplePipeline, {
      taskQueue,
      workflowId: uniqueTaskQueue(),
      args: [{ ticketId: exampleTicketId }],
    });
    if (approve) {
      await handle.signal(approveSignal);
    }
    await handle.result();
    return handle.fetchHistory();
  });
}

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  approvedHistory = await recordHistory(true);
  expiredHistory = await recordHistory(false);
  return () => env.teardown();
}, 180_000);

describe('example pipeline replay', () => {
  it('replays an approved run without a determinism violation', async () => {
    await expect(
      Worker.runReplayHistory({ workflowBundle }, approvedHistory),
    ).resolves.toBeUndefined();
  });

  it('replays an expired run without a determinism violation', async () => {
    await expect(
      Worker.runReplayHistory({ workflowBundle }, expiredHistory),
    ).resolves.toBeUndefined();
  });

  it('catches a change that would break runs already in flight', async () => {
    const changedBundle = await bundleWorkflowCode({
      workflowsPath: changedWorkflowsPath,
      logger: silentLogger,
    });
    await expect(
      Worker.runReplayHistory({ workflowBundle: changedBundle }, approvedHistory),
    ).rejects.toMatchObject({ name: 'DeterminismViolationError' });
  });
});
