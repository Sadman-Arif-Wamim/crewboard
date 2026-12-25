import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultRoleLimits,
  parseCommitId,
  type RunFailureReason,
  type StageJobResult,
} from '@crewboard/domain';
import { OrgId } from '@crewboard/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClaimedJob, RepositoryAnswer } from './api.ts';
import { failedRun } from './run-work.ts';
import type { JobResult } from './job-handler.ts';
import { inWorkspaces, type WorkspaceJobHandler } from './workspace-handler.ts';
import {
  BaseCommitMissing,
  type Workspace,
  type WorkspaceJob,
  type Workspaces,
} from './workspace.ts';
import { claimedContract } from './test-support/contract.ts';

const orgIdResult = OrgId.parse('01936d8a-0000-7000-8000-000000000001');
if (!orgIdResult.ok) {
  throw new Error('Expected a valid organization ID.');
}
const orgId = orgIdResult.value;
const signal = new AbortController().signal;

const exampleCommit = parseCommitId('c0ffee'.padEnd(40, '0'));
if (!exampleCommit.ok) {
  throw new Error('Expected a valid commit ID.');
}
/** A run that committed one file and has no test command. */
const succeededRun: StageJobResult = {
  outcome: 'succeeded',
  change: { commit: exampleCommit.value, diff: { filesChanged: 1, insertions: 1, deletions: 0 } },
  test: { status: 'not_configured' },
};
const succeeded: JobResult = { kind: 'finished', result: succeededRun };

/** How a job that fails for `reason` ends; the message is checked where it matters. */
function failedWith(reason: RunFailureReason): JobResult {
  const message: string = expect.any(String) as string;
  return { kind: 'finished', result: { ...failedRun(reason, ''), message } };
}

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-workspace-handler-test-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const job: ClaimedJob = {
  id: '01936d8a-0000-7000-8000-000000000010',
  projectId: '01936d8a-0000-7000-8000-000000000011',
  ticketId: '01936d8a-0000-7000-8000-000000000012',
  briefId: null,
  runId: '01936d8a-0000-7000-8000-000000000013',
  stage: 'build',
  attempt: 1,
  engine: 'sim',
  contract: claimedContract('builder'),
  baseCommit: 'c0ffee'.padEnd(40, '0'),
  baseRunId: null,
  fencingToken: 3,
  leaseDurationMs: 30_000,
  limits: defaultRoleLimits.builder,
  baseTestsPassed: false,
  traceparent: null,
};

const workspace: Workspace = {
  path: 'workspaces/job',
  branch: 'crewboard/ticket/run',
  gitDir: 'repositories/project.git/worktrees/job',
  pipelineCommit: exampleCommit.value,
};

const bundle = (text: string): RepositoryAnswer => ({
  kind: 'bundle',
  body: new Response(text).body ?? new ReadableStream(),
  sizeBytes: text.length,
});

/** The wrapper around fakes; records what happened to the workspace, in order. */
function aHandler(options: {
  readonly answer?: RepositoryAnswer;
  readonly create?: () => Promise<Workspace>;
  readonly inner?: WorkspaceJobHandler['run'];
  readonly maxBundleBytes?: number;
}) {
  const happened: string[] = [];
  const logs: string[] = [];
  const workspaces: Workspaces = {
    downloadPath: (target) => join(folder, `${target.id}.bundle`),
    create: async (target: WorkspaceJob) => {
      happened.push(`create from ${await readFile(join(folder, `${target.id}.bundle`), 'utf8')}`);
      return options.create === undefined ? workspace : options.create();
    },
    remove: (target: WorkspaceJob) => {
      happened.push(`remove ${target.id}`);
      return Promise.resolve();
    },
    sweep: () => Promise.reject(new Error('Not swept by the handler.')),
  };
  const handler = inWorkspaces(
    {
      orgId,
      repositories: { fetchRepository: () => Promise.resolve(options.answer ?? bundle('')) },
      workspaces,
      maxBundleBytes: options.maxBundleBytes ?? 100,
      log: {
        warn: (_details, message) => logs.push(message),
        error: (_details, message) => logs.push(message),
      },
    },
    {
      run:
        options.inner ??
        ((_job, given) => {
          happened.push(`run in ${given.path}`);
          return Promise.resolve<JobResult>(succeeded);
        }),
    },
  );
  return { handler, happened, logs };
}

describe('inWorkspaces', () => {
  it('answers a lost lease and a revoked credential as stopped, removing nothing made', async () => {
    for (const answer of [{ kind: 'lost', code: 'StaleLease' }, { kind: 'revoked' }] as const) {
      const { handler, happened } = aHandler({ answer });
      expect(await handler.run(job, signal)).toEqual({ kind: 'stopped' });
      expect(happened).toEqual([`remove ${job.id}`]);
    }
  });

  it('fails a job whose base commit is not where the job says', async () => {
    const { handler, logs } = aHandler({ answer: { kind: 'unavailable' } });
    expect(await handler.run(job, signal)).toEqual(failedWith('repository_unavailable'));
    expect(logs).toEqual([
      'the job’s base commit is not on the branch it starts from, so the job fails',
    ]);
  });

  it('fails a job whose repository is larger than the cap, before writing it', async () => {
    const { handler, happened } = aHandler({
      answer: bundle('larger than ten'),
      maxBundleBytes: 10,
    });
    expect(await handler.run(job, signal)).toEqual(failedWith('repository_too_large'));
    expect(happened).toEqual([`remove ${job.id}`]);
  });

  it('fails a job whose server sent IDs that do not parse, fetching nothing', async () => {
    const { handler, happened } = aHandler({});
    expect(await handler.run({ ...job, baseRunId: 'not-an-id' }, signal)).toEqual(
      failedWith('invalid_job'),
    );
    expect(await handler.run({ ...job, baseCommit: 'not-a-commit' }, signal)).toEqual(
      failedWith('invalid_job'),
    );
    expect(happened).toEqual([]);
  });

  it('runs the job in a workspace made from the fetched bundle, then removes it', async () => {
    const { handler, happened } = aHandler({ answer: bundle('example bundle') });
    expect(await handler.run(job, signal)).toEqual(succeeded);
    expect(happened).toEqual([
      'create from example bundle',
      `run in ${workspace.path}`,
      `remove ${job.id}`,
    ]);
  });

  it('removes the workspace when the inner handler throws, and throws on', async () => {
    const { handler, happened } = aHandler({
      inner: () => Promise.reject(new Error('the agent crashed')),
    });
    await expect(handler.run(job, signal)).rejects.toThrow('the agent crashed');
    expect(happened.at(-1)).toBe(`remove ${job.id}`);
  });

  it('fails a job whose bundle lacks its base commit', async () => {
    const { handler, happened, logs } = aHandler({
      create: () => Promise.reject(new BaseCommitMissing()),
    });
    expect(await handler.run(job, signal)).toEqual(failedWith('repository_unavailable'));
    expect(logs).toEqual([`${new BaseCommitMissing().message} The job fails.`]);
    expect(happened.at(-1)).toBe(`remove ${job.id}`);
  });
});
