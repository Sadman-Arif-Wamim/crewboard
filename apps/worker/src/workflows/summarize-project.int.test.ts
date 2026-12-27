import type { SummaryVersion } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import type { CommitId, ProjectSummary } from '@crewboard/domain';
import { OrgId, ProjectId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator } from '@crewboard/kernel/system';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSummaryActivities } from '../activities/summary-activities.ts';
import { createLimiter } from '../limiter.ts';
import { requestSummary } from '../repositories/summary-starter.ts';
import { commitIdOf } from '../test-support/repository.ts';
import {
  createTimeSkippingEnvironment,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

const [first, second] = [commitIdOf('a'.repeat(40)), commitIdOf('b'.repeat(40))];
const summary: ProjectSummary = {
  tree: { files: 0, folders: [], hidden: 0, unnamed: 0, isPartial: false },
  ...{ languages: [], test: null, install: null, readme: null },
  pipeline: { source: 'invalid' },
};

/** The project's main and its stored summary, which outlive each worker, as the real ones do. */
let main: CommitId;
let stored: SummaryVersion | undefined;
let project: { readonly orgId: OrgId; readonly projectId: ProjectId };
let summarized: CommitId[];

beforeEach(() => {
  main = first;
  stored = undefined;
  summarized = [];
  project = {
    orgId: OrgId.generate(systemIdGenerator),
    projectId: ProjectId.generate(systemIdGenerator),
  };
});

/** Runs `test` beside a worker whose summaries are made by `summarize`. */
async function withWorker(
  summarize: (commit: CommitId) => Promise<void>,
  test: (request: () => ReturnType<typeof requestSummary>) => Promise<void>,
): Promise<void> {
  const taskQueue = uniqueTaskQueue();
  const activities = createSummaryActivities({
    clock: systemClock,
    tracer: createRecordingTracer(),
    limiter: createLimiter(1),
    readMain: () => Promise.resolve(main),
    summarize: async (_project, commit) => {
      summarized.push(commit);
      await summarize(commit);
      return summary;
    },
    store: {
      versionOf: () => Promise.resolve(stored),
      save: ({ commit, format }, replaced) => {
        if (stored?.commit !== replaced?.commit) {
          return Promise.resolve(false);
        }
        stored = { commit, format };
        return Promise.resolve(true);
      },
    },
  });
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    ...{ taskQueue, workflowBundle, activities },
  });
  await worker.runUntil(() =>
    test(() => requestSummary({ client: env.client, taskQueue }, project)),
  );
}

describe('summarizeProject', { timeout: 60_000 }, () => {
  it('summarizes main, and does so again after a later change', async () => {
    await withWorker(
      () => Promise.resolve(),
      async (request) => {
        await (await request()).result();
        expect(stored?.commit).toBe(first);
        main = second;
        await (await request()).result();
        expect(stored?.commit).toBe(second);
      },
    );
    expect(summarized).toEqual([first, second]);
  });

  it('looks once more when a merge lands after it has read main’s tip', async () => {
    const reading = Promise.withResolvers<undefined>();
    const merged = Promise.withResolvers<undefined>();
    await withWorker(
      async (commit) => {
        if (commit === first) {
          // The tip has been read by now.
          reading.resolve(undefined);
          await merged.promise;
        }
      },
      async (request) => {
        const running = await request();
        await reading.promise;
        main = second;
        const joined = await request();
        expect(joined.signaledRunId).toBe(running.signaledRunId);
        merged.resolve(undefined);
        await running.result();
      },
    );
    expect(summarized).toEqual([first, second]);
    expect(stored?.commit).toBe(second);
  });

  it('tries five times, then fails, and starts again when asked', async () => {
    let isBroken = true;
    await withWorker(
      () => (isBroken ? Promise.reject(new Error('Example fault.')) : Promise.resolve()),
      async (request) => {
        await expect((await request()).result()).rejects.toThrow('Workflow execution failed');
        expect(summarized).toHaveLength(5);
        expect(stored).toBeUndefined();
        isBroken = false;
        await (await request()).result();
        await vi.waitFor(() => {
          expect(stored?.commit).toBe(first);
        });
      },
    );
  });

  it('looks again after a failure when main changed meanwhile', async () => {
    const reading = Promise.withResolvers<undefined>();
    const merged = Promise.withResolvers<undefined>();
    await withWorker(
      async (commit) => {
        if (commit === first) {
          reading.resolve(undefined);
          await merged.promise;
          throw new Error('Example fault.');
        }
      },
      async (request) => {
        const running = await request();
        await reading.promise;
        await request();
        main = second;
        merged.resolve(undefined);
        await running.result();
      },
    );
    expect(stored?.commit).toBe(second);
  });
});
