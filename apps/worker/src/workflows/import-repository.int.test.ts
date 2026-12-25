import { importRefused, type ImportFailureReason } from '@crewboard/domain';
import { err, ok } from '@crewboard/kernel';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createImportActivities,
  type ImportActivityDeps,
  type ImportFiles,
  type ImportSteps,
} from '../activities/import-activities.ts';
import { createLimiter } from '../limiter.ts';
import { ImportFilesMissing } from '../repositories/import-repository.ts';
import {
  createTimeSkippingEnvironment,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { commitIdOf } from '../test-support/repository.ts';
import { importRepository, type ImportRepositoryInput } from './import-repository.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

const commit = commitIdOf('3b18e512dba79e4c8300dd08aeb37f8e728b8dad');
const input: ImportRepositoryInput = {
  orgId: '01900000-0000-7000-8000-000000000001',
  projectId: '01900000-0000-7000-8000-000000000002',
  importId: '01900000-0000-7000-8000-000000000003',
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
};

/** What the activities did, in order. */
let done: string[];
beforeEach(() => {
  done = [];
});
const note = (what: string) => {
  done.push(what);
  return Promise.resolve();
};

async function run(
  overrides: {
    readonly files?: Partial<ImportFiles>;
    readonly steps?: Partial<ImportSteps>;
    readonly timeoutMs?: number;
  } = {},
): Promise<unknown> {
  const deps: ImportActivityDeps = {
    files: {
      prepare: async (_target, from, onPhase) => {
        await note(from.source);
        await onPhase('checking');
        return ok(commit);
      },
      place: () => note('place'),
      removeUnrecorded: () => note('remove unrecorded'),
      discard: () => note('discard'),
      ...overrides.files,
    },
    steps: {
      sourceOf: () => Promise.resolve({ source: 'bundle', bytes: 1_024 }),
      report: async (_target, { phase }) => {
        await note(phase);
        return true;
      },
      finish: async (_input, place) => {
        await place();
        await note('ready');
        return 'recorded';
      },
      fail: async ({ reason }, removeRepository) => {
        await removeRepository();
        await note(`failed: ${reason}`);
        return 'recorded';
      },
      ...overrides.steps,
    },
    limiter: createLimiter(1),
    timeoutMs: overrides.timeoutMs ?? 20_000,
  };
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    ...{ taskQueue, workflowBundle, activities: createImportActivities(deps) },
  });
  return worker.runUntil(() =>
    env.client.workflow.execute(importRepository, {
      ...{ taskQueue, workflowId: uniqueTaskQueue(), args: [input] },
    }),
  );
}

describe('importRepository', { timeout: 30_000 }, () => {
  it('prepares the repository, records it ready, and removes the upload', async () => {
    expect(await run()).toEqual({ reason: null });
    expect(done).toEqual(['bundle', 'checking', 'place', 'ready', 'discard']);
  });

  it('records the reason a repository is refused for, without trying it again', async () => {
    let tries = 0;
    const prepare = () => {
      tries += 1;
      return Promise.resolve(err(importRefused('no_default_branch')));
    };
    expect(await run({ files: { prepare } })).toEqual({ reason: 'no_default_branch' });
    expect(tries).toBe(1);
    expect(done).toEqual(['remove unrecorded', 'failed: no_default_branch', 'discard']);
  });

  it('retries a fault, and records the repository once that passes', async () => {
    let tries = 0;
    const prepare = () => {
      tries += 1;
      return tries < 3 ? Promise.reject(new Error('Example fault.')) : Promise.resolve(ok(commit));
    };
    expect(await run({ files: { prepare } })).toEqual({ reason: null });
    expect(tries).toBe(3);
  });

  it.each<[string, Parameters<typeof run>[0], ImportFailureReason]>([
    [
      'its files are gone',
      { files: { prepare: () => Promise.reject(new ImportFilesMissing()) } },
      'server_fault',
    ],
    [
      'it cannot be put in place',
      { files: { place: () => Promise.reject(new ImportFilesMissing()) } },
      'server_fault',
    ],
    [
      'it takes too long',
      {
        files: {
          prepare: (_target, _from, _onPhase, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(signal.reason as Error);
              });
            }),
        },
        timeoutMs: 50,
      },
      'timed_out',
    ],
    [
      'another attempt replaced it',
      { steps: { report: () => Promise.resolve(false) } },
      'replaced',
    ],
    [
      'it had ended before a worker took it',
      { steps: { sourceOf: () => Promise.resolve(undefined) } },
      'replaced',
    ],
  ])('ends as failed when %s', async (_name, overrides, reason) => {
    expect(await run(overrides)).toEqual({ reason });
    expect(done.slice(-3)).toEqual(['remove unrecorded', `failed: ${reason}`, 'discard']);
    expect(done).not.toContain('ready');
  });

  it('tries to record a failure until it is recorded', async () => {
    let tries = 0;
    const fail: ImportSteps['fail'] = () => {
      tries += 1;
      return tries < 4 ? Promise.reject(new Error('Example fault.')) : Promise.resolve('recorded');
    };
    const prepare = () => Promise.resolve(err(importRefused('damaged')));
    expect(await run({ files: { prepare }, steps: { fail } })).toEqual({ reason: 'damaged' });
    expect(tries).toBe(4);
  });
});
