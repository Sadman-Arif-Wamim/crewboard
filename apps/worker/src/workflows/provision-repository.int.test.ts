import { parseCommitId, type CommitId } from '@crewboard/domain';
import { err, ok } from '@crewboard/kernel';
import { ActivityFailure, ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRepositoryActivities,
  type RecordRepositoryRequest,
  type RepositoryActivityDeps,
} from '../activities/repository-activities.ts';
import type { RepositoryRequest } from '../repositories/create-repository.ts';
import {
  createTimeSkippingEnvironment,
  type History,
  silentLogger,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { provisionRepository, type ProvisionRepositoryInput } from './provision-repository.ts';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundle;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([
    createTimeSkippingEnvironment(),
    bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
  ]);
  return () => env.teardown();
}, 180_000);

const parsedCommit = parseCommitId('3b18e512dba79e4c8300dd08aeb37f8e728b8dad');
if (!parsedCommit.ok) {
  throw new Error('The example commit does not parse.');
}
const commit: CommitId = parsedCommit.value;

const input: ProvisionRepositoryInput = {
  orgId: '01900000-0000-7000-8000-000000000001',
  projectId: '01900000-0000-7000-8000-000000000002',
  seed: 'node-starter',
  createdAtEpochMs: Date.UTC(2026, 0, 1),
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
};

/** Fakes for both activities' dependencies, recording what each was asked. */
function fakes(createRepository?: RepositoryActivityDeps['createRepository']) {
  const created: RepositoryRequest[] = [];
  const recorded: RecordRepositoryRequest[] = [];
  const deps: RepositoryActivityDeps = {
    createRepository: (request, signal) => {
      created.push(request);
      return createRepository?.(request, signal) ?? Promise.resolve(ok(commit));
    },
    recordRepository: (request) => {
      recorded.push(request);
      return Promise.resolve(ok({ kind: 'recorded', eventSeq: 2 }));
    },
  };
  return { deps, created, recorded };
}

/** Runs the workflow to its end with the given activities; resolves with its outcome and history. */
async function run(
  deps: RepositoryActivityDeps,
  workflowInput: ProvisionRepositoryInput = input,
): Promise<{ readonly outcome: unknown; readonly history: History }> {
  const taskQueue = uniqueTaskQueue();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle,
    activities: createRepositoryActivities(deps),
  });
  return worker.runUntil(async () => {
    const handle = await env.client.workflow.start(provisionRepository, {
      taskQueue,
      workflowId: uniqueTaskQueue(),
      args: [workflowInput],
    });
    const outcome: unknown = await handle.result().catch((error: unknown) => error);
    return { outcome, history: await handle.fetchHistory() };
  });
}

function activityAttempts(history: History): number {
  return (history.events ?? []).filter((event) => event.activityTaskStartedEventAttributes).length;
}

describe('provisionRepository', () => {
  it('creates the repository from the parsed input, then records its first commit', async () => {
    const { deps, created, recorded } = fakes();
    const { outcome, history } = await run(deps);

    expect(outcome).toEqual({ initialCommit: commit });
    expect(created).toEqual([
      {
        orgId: input.orgId,
        projectId: input.projectId,
        startingPoint: { kind: 'seed', seed: 'node-starter' },
        createdAtEpochMs: input.createdAtEpochMs,
      },
    ]);
    expect(recorded).toEqual([
      {
        orgId: input.orgId,
        projectId: input.projectId,
        initialCommit: commit,
        traceId: input.traceId,
      },
    ]);
    // Retryable faults get an hour, at most a minute apart, with no limit on attempts.
    const scheduled = (history.events ?? []).find(
      (event) => event.activityTaskScheduledEventAttributes,
    )?.activityTaskScheduledEventAttributes;
    expect(Number(scheduled?.scheduleToCloseTimeout?.seconds)).toBe(3600);
    expect(Number(scheduled?.retryPolicy?.maximumInterval?.seconds)).toBe(60);
    expect(scheduled?.retryPolicy?.maximumAttempts ?? 0).toBe(0);
  });

  it('starts an empty repository when the project names no seed', async () => {
    const { deps, created } = fakes();
    await run(deps, { ...input, seed: null });
    expect(created.map((request) => request.startingPoint)).toEqual([{ kind: 'empty' }]);
  });

  it('retries a fault until the repository is created', async () => {
    let attempts = 0;
    const { deps, recorded } = fakes(() => {
      attempts += 1;
      return attempts < 3
        ? Promise.reject(new Error('example git timeout'))
        : Promise.resolve(ok(commit));
    });
    const { outcome } = await run(deps);
    expect(outcome).toEqual({ initialCommit: commit });
    expect(attempts).toBe(3);
    expect(recorded).toHaveLength(1);
  });

  it('fails once on a conflict, without retrying or recording anything', async () => {
    const { deps, created, recorded } = fakes(() =>
      Promise.resolve(err({ code: 'RepositoryConflict', message: 'Example conflict.' })),
    );
    const { outcome, history } = await run(deps);

    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    const activityFailure = (outcome as WorkflowFailedError).cause;
    expect(activityFailure).toBeInstanceOf(ActivityFailure);
    expect(activityFailure?.cause).toBeInstanceOf(ApplicationFailure);
    expect(activityFailure?.cause).toMatchObject({
      type: 'RepositoryConflict',
      nonRetryable: true,
    });
    expect(created).toHaveLength(1);
    expect(activityAttempts(history)).toBe(1);
    expect(recorded).toEqual([]);
  });

  it.each([
    { field: 'an organization ID', change: { orgId: 'not-an-id' }, code: 'InvalidId' },
    { field: 'a project ID', change: { projectId: 'not-an-id' }, code: 'InvalidId' },
    { field: 'a seed', change: { seed: 'no-such-seed' }, code: 'UnknownSeed' },
  ])('fails at once on $field that does not parse', async ({ change, code }) => {
    const { deps, created } = fakes();
    const { outcome } = await run(deps, { ...input, ...change });
    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    expect((outcome as WorkflowFailedError).cause).toMatchObject({
      type: code,
      nonRetryable: true,
    });
    expect(created).toEqual([]);
  });
});
