import { ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createExampleActivities,
  type ExampleActivityDeps,
  type StageRequest,
} from '../activities/example-activities.ts';
import {
  createTimeSkippingEnvironment,
  exampleTicketId,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
  workflowTimeline,
} from '../test-support/temporal.ts';
import { approveSignal, cooldownMs, examplePipeline, gateTimeoutMs } from './example-pipeline.ts';

const oneDayMs = 24 * 60 * 60 * 1000;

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

const passingStage: ExampleActivityDeps['performStage'] = (request) =>
  Promise.resolve({ stage: request.stage, outcome: 'passed' });

/** Runs `scenario` with a worker on a fresh task queue, then shuts the worker down. */
async function withWorker<T>(
  performStage: ExampleActivityDeps['performStage'],
  scenario: (taskQueue: string) => Promise<T>,
): Promise<T> {
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: createExampleActivities({ performStage }),
  });
  return worker.runUntil(scenario(taskQueue));
}

function startPipeline(taskQueue: string, ticketId: string = exampleTicketId) {
  return env.client.workflow.start(examplePipeline, {
    taskQueue,
    workflowId: uniqueTaskQueue(),
    args: [{ ticketId }],
  });
}

describe('examplePipeline', () => {
  it('runs the stage for the ticket, then waits out the cooldown before an early approval counts', async () => {
    const requests: StageRequest[] = [];
    const realStartMs = Date.now();

    const { result, timeline } = await withWorker(
      (request, signal) => {
        requests.push(request);
        return passingStage(request, signal);
      },
      async (taskQueue) => {
        const handle = await startPipeline(taskQueue);
        await handle.signal(approveSignal);
        return { result: await handle.result(), timeline: await workflowTimeline(handle) };
      },
    );

    expect(result).toEqual({ kind: 'approved', report: { stage: 'build', outcome: 'passed' } });
    expect(requests).toEqual([{ ticketId: exampleTicketId, stage: 'build' }]);
    expect(timeline.firedTimersMs).toEqual([cooldownMs]);
    expect(timeline.durationMs).toBeGreaterThanOrEqual(cooldownMs);
    expect(timeline.durationMs).toBeLessThan(gateTimeoutMs);
    // Time skipping, not waiting: the minute-long timer passes in moments of real time.
    expect(Date.now() - realStartMs).toBeLessThan(cooldownMs);
  });

  it('is approved when a person approves while the gate is open', async () => {
    const { result, timeline } = await withWorker(passingStage, async (taskQueue) => {
      const handle = await startPipeline(taskQueue);
      await env.sleep(cooldownMs + oneDayMs);
      await handle.signal(approveSignal);
      return { result: await handle.result(), timeline: await workflowTimeline(handle) };
    });

    expect(result.kind).toBe('approved');
    expect(timeline.firedTimersMs).toEqual([cooldownMs]);
    expect(timeline.durationMs).toBeGreaterThanOrEqual(cooldownMs + oneDayMs);
    expect(timeline.durationMs).toBeLessThan(cooldownMs + gateTimeoutMs);
  });

  it('expires the gate when nobody approves within seven days', async () => {
    const realStartMs = Date.now();

    const { result, timeline } = await withWorker(passingStage, async (taskQueue) => {
      const handle = await startPipeline(taskQueue);
      return { result: await handle.result(), timeline: await workflowTimeline(handle) };
    });

    expect(result).toEqual({ kind: 'gate-expired', report: { stage: 'build', outcome: 'passed' } });
    expect(timeline.firedTimersMs).toEqual([cooldownMs, gateTimeoutMs]);
    expect(timeline.durationMs).toBeGreaterThanOrEqual(cooldownMs + gateTimeoutMs);
    expect(Date.now() - realStartMs).toBeLessThan(cooldownMs);
  });

  it('retries a stage that fails, then carries on', async () => {
    let attempts = 0;
    const result = await withWorker(
      (request, signal) => {
        attempts += 1;
        return attempts < 3
          ? Promise.reject(new Error('example stage failure'))
          : passingStage(request, signal);
      },
      async (taskQueue) => {
        const handle = await startPipeline(taskQueue);
        await handle.signal(approveSignal);
        return handle.result();
      },
    );

    expect(attempts).toBe(3);
    expect(result.kind).toBe('approved');
  });

  it('fails without running the stage when the ticket ID is invalid', async () => {
    let stageRan = false;
    const outcome = await withWorker(
      (request, signal) => {
        stageRan = true;
        return passingStage(request, signal);
      },
      async (taskQueue) => {
        const handle = await startPipeline(taskQueue, 'not-a-ticket-id');
        return handle.result().then(
          () => undefined,
          (error: unknown) => error,
        );
      },
    );

    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    const cause = outcome instanceof WorkflowFailedError ? outcome.cause : undefined;
    expect(cause).toBeInstanceOf(ApplicationFailure);
    expect(cause instanceof ApplicationFailure ? cause.type : undefined).toBe('InvalidId');
    expect(stageRan).toBe(false);
  });
});
