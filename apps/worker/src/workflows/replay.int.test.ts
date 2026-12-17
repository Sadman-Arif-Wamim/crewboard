// A ticket's pipeline runs for days, so its workflow must replay histories that older workers wrote.
// The history beside this file was recorded once and is committed: a change to the workflow that
// cannot replay it would break tickets in flight, and needs `patched` (ADR 0004), not a new history.
// To add one after such a change, run this file with CREWBOARD_RECORD_HISTORY set to a file name.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInMemoryPipelines, createRecordingTracer } from '@crewboard/app/testing';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  aPipelineTicket,
  built,
  buildStage,
  checked,
  commitOf,
  failedFor,
  qaStage,
  reviewStage,
  testsFailed,
} from '../test-support/pipeline.ts';
import {
  createTimeSkippingEnvironment,
  type History,
  quietRuntime,
  silentLogger,
  testClientIdentity,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { decideStageSignal, ticketPipeline } from './ticket-pipeline.ts';

const changedWorkflowsPath = fileURLToPath(
  new URL('../test-support/changed-workflows/index.ts', import.meta.url),
);
const historyPath = (name: string) =>
  fileURLToPath(new URL(`./histories/${name}`, import.meta.url));
const recordTo = process.env['CREWBOARD_RECORD_HISTORY'];

let workflowBundle: WorkflowBundle;
let committed: unknown;
let committedText: string;

beforeAll(async () => {
  quietRuntime();
  workflowBundle = await bundleWorkflowCode({ workflowsPath, logger: silentLogger });
  committedText =
    recordTo === undefined ? await readFile(historyPath('ticket-pipeline-v1.json'), 'utf8') : '{}';
  committed = JSON.parse(committedText);
}, 180_000);

/** Runs a pipeline with a failed attempt and a QA return to its end; answers its history. */
async function recordHistory(): Promise<History> {
  const env = await createTimeSkippingEnvironment();
  try {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    const pipeline = aPipelineTicket({
      client: env.client,
      board: {
        ...createInMemoryPipelines(),
        clock,
        ids: createSeededIdGenerator(clock, createSeededRandom(32)),
        tracer: createRecordingTracer(),
      },
      stages: [buildStage, qaStage, reviewStage],
      results: [
        failedFor('agent_failed'),
        built(commitOf(1)),
        testsFailed,
        built(commitOf(2)),
        checked,
      ],
    });
    const taskQueue = uniqueTaskQueue();
    const worker = await Worker.create({
      connection: env.nativeConnection,
      identity: testWorkerIdentity,
      taskQueue,
      workflowBundle,
      activities: pipeline.activities,
    });
    return await worker.runUntil(async () => {
      const handle = await env.client.workflow.start(ticketPipeline, {
        taskQueue,
        workflowId: uniqueTaskQueue(),
        args: [pipeline.input],
      });
      await handle.signal(decideStageSignal, {
        stage: 'review',
        commit: commitOf(2),
        decision: 'approve',
        reviewerId: pipeline.reviewerId,
      });
      expect(await handle.result()).toEqual({ kind: 'done' });
      return handle.fetchHistory();
    });
  } finally {
    await env.teardown();
  }
}

/** The history as Temporal's tools write it, without stack traces, which hold local paths. */
function historyJson(history: History): string {
  const { historyToJSON } = createRequire(
    createRequire(import.meta.url).resolve('@temporalio/client'),
  )('@temporalio/common/lib/proto-utils') as { historyToJSON: (history: History) => string };
  const clean: unknown = JSON.parse(historyToJSON(history), (key, value: unknown) =>
    key === 'stackTrace' ? undefined : value,
  );
  return `${JSON.stringify(clean, null, 2)}\n`;
}

describe('ticket pipeline replay', () => {
  it.runIf(recordTo !== undefined)('records a new history', { timeout: 60_000 }, async () => {
    await writeFile(historyPath(recordTo ?? ''), historyJson(await recordHistory()), {
      flag: 'wx',
    });
  });

  describe.skipIf(recordTo !== undefined)('of the committed history', { timeout: 60_000 }, () => {
    it('runs today’s workflow without a determinism violation', async () => {
      await expect(Worker.runReplayHistory({ workflowBundle }, committed)).resolves.toBeUndefined();
    });

    it('catches a change that would break tickets already in flight', async () => {
      const changedBundle = await bundleWorkflowCode({
        workflowsPath: changedWorkflowsPath,
        logger: silentLogger,
      });
      await expect(
        Worker.runReplayHistory({ workflowBundle: changedBundle }, committed),
      ).rejects.toMatchObject({ name: 'DeterminismViolationError' });
    });

    it('holds only fake identities, and nothing of the machine that recorded it', () => {
      const identities = [...committedText.matchAll(/"identity": "([^"]*)"/g)].map(([, id]) => id);
      expect(new Set(identities)).toEqual(new Set([testClientIdentity, testWorkerIdentity]));
      const payloads = [...committedText.matchAll(/"data": "([^"]*)"/g)].map(([, data]) =>
        Buffer.from(data ?? '', 'base64').toString('utf8'),
      );
      const everything = [committedText, ...payloads].join('\n');
      expect(everything).not.toMatch(/stackTrace|[A-Za-z]:[\\/]|\/home\/|\/Users\//);
      for (const own of [hostname(), userInfo().username]) {
        // A CI machine's short names, such as "runner", can be ordinary words of a history.
        expect(own.length > 6 && everything.includes(own)).toBe(false);
      }
    });
  });

  it('runs a history recorded today', { timeout: 60_000 }, async () => {
    await expect(
      Worker.runReplayHistory({ workflowBundle }, await recordHistory()),
    ).resolves.toBeUndefined();
  });
});
