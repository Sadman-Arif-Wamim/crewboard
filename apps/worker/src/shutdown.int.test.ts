import { setTimeout as delay } from 'node:timers/promises';
import { parseCommitId } from '@crewboard/domain';
import { ok } from '@crewboard/kernel';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRepositoryActivities,
  type RepositoryActivityDeps,
} from './activities/repository-activities.ts';
import {
  createTimeSkippingEnvironment,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from './test-support/temporal.ts';
import { provisionRepository } from './workflows/provision-repository.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

/** Work that runs until the test releases it, or until Temporal aborts it. */
function heldWork() {
  let markStarted = (): void => undefined;
  let release = (): void => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = { finished: false, aborted: false };
  const createRepository: RepositoryActivityDeps['createRepository'] = async (_request, signal) => {
    markStarted();
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => {
        resolve();
      });
    });
    await Promise.race([released, aborted]);
    if (signal.aborted) {
      seen.aborted = true;
      throw new Error('example work stopped by cancellation');
    }
    seen.finished = true;
    const commit = parseCommitId('3b18e512dba79e4c8300dd08aeb37f8e728b8dad');
    if (!commit.ok) {
      throw new Error('The example commit does not parse.');
    }
    return ok(commit.value);
  };
  return { createRepository, started, release, seen };
}

async function startHeldWorkflow(work: ReturnType<typeof heldWork>, shutdownGraceTimeMs: number) {
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: createRepositoryActivities({
      createRepository: work.createRepository,
      recordRepository: () => Promise.reject(new Error('not used')),
    }),
    shutdownGraceTime: shutdownGraceTimeMs,
  });
  const running = worker.run();
  const handle = await env.client.workflow.start(provisionRepository, {
    taskQueue,
    workflowId: uniqueTaskQueue(),
    args: [
      {
        orgId: '01900000-0000-7000-8000-000000000001',
        projectId: '01900000-0000-7000-8000-000000000002',
        seed: null,
        createdAtEpochMs: 1_800_000_000_000,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      },
    ],
  });
  await work.started;
  return { worker, running, handle };
}

describe('worker shutdown', () => {
  it('lets an in-flight activity finish before the worker stops', async () => {
    const work = heldWork();
    const { worker, running, handle } = await startHeldWorkflow(work, 60_000);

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

    work.release();
    await running;

    expect(work.seen).toEqual({ finished: true, aborted: false });
    const events = (await handle.fetchHistory()).events ?? [];
    expect(events.some((event) => event.activityTaskCompletedEventAttributes)).toBe(true);
    await handle.terminate('test finished');
  });

  it('cancels an activity that outlives the shutdown grace time', async () => {
    const work = heldWork();
    const { worker, running, handle } = await startHeldWorkflow(work, 200);

    worker.shutdown();
    await running;

    expect(work.seen).toEqual({ finished: false, aborted: true });
    await handle.terminate('test finished');
  });
});
