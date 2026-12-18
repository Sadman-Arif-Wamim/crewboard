// The review signaller against Temporal's time-skipping test server and the real workflow, whose
// stages run over the in-memory board: a decision reaches the pipeline however often it is
// delivered, and a pipeline that has ended counts as done.
import { createInMemoryPipelines, createRecordingTracer } from '@crewboard/app/testing';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  aPipelineTicket,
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
import { ticketPipeline } from '../workflows/ticket-pipeline.ts';
import { deliverReviewDecision } from './review-signaller.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

const signal = () => AbortSignal.timeout(20_000);

describe('the review signaller', { timeout: 60_000 }, () => {
  it('approves the review the pipeline waits for, once however often it is delivered', async () => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    const pipeline = aPipelineTicket({
      client: env.client,
      board: {
        ...createInMemoryPipelines(),
        clock,
        ids: createSeededIdGenerator(clock, createSeededRandom(38)),
        tracer: createRecordingTracer(),
      },
      stages: [buildStage, reviewStage],
      results: [built(commitOf(1))],
    });
    const taskQueue = uniqueTaskQueue();
    const worker = await Worker.create({
      connection: env.nativeConnection,
      identity: testWorkerIdentity,
      taskQueue,
      workflowBundle,
      activities: pipeline.activities,
    });
    const { input } = pipeline;
    const outcome = await worker.runUntil(async () => {
      // The workflow ID is the ticket ID, as the pipeline starter makes it.
      const handle = await env.client.workflow.start(ticketPipeline, {
        taskQueue,
        workflowId: input.ticketId,
        args: [input],
      });
      const review = await vi.waitFor(
        () => {
          const [open] = [...pipeline.reviews.values()];
          if (open === undefined) {
            throw new Error('No review is open yet.');
          }
          return open;
        },
        { timeout: 20_000, interval: 50 },
      );
      const event = {
        type: 'ticket.review_decided',
        payload: {
          ...{ org_id: input.orgId, project_id: input.projectId, ticket_id: input.ticketId },
          ...{ review_id: review.id, commit: review.commit, decision: 'approved' },
          decided_by: pipeline.reviewerId,
        },
      };
      await deliverReviewDecision(env.client, event, signal());
      await deliverReviewDecision(env.client, event, signal());
      const result = await handle.result();
      // Delivered again after the pipeline ended: nothing is left to tell it.
      await expect(deliverReviewDecision(env.client, event, signal())).resolves.toBeUndefined();
      return result;
    });

    expect(outcome).toEqual({ kind: 'done' });
    expect(pipeline.ticket()).toMatchObject({ status: 'Done', approvedBy: pipeline.reviewerId });
    expect(pipeline.events.filter((type) => type === 'TicketApproved')).toHaveLength(1);
  });

  it('ignores every other event', async () => {
    await expect(
      deliverReviewDecision(env.client, { type: 'ticket.done', payload: {} }, signal()),
    ).resolves.toBeUndefined();
  });
});
