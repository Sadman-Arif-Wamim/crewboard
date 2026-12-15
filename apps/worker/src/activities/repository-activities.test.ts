import { parseCommitId, type CommitId } from '@crewboard/domain';
import { err, ok, OrgId, ProjectId } from '@crewboard/kernel';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { describe, expect, it } from 'vitest';
import type { RepositoryRequest } from '../repositories/create-repository.ts';
import { silentLogger } from '../test-support/temporal.ts';
import {
  createRepositoryActivities,
  type RecordRepositoryRequest,
  type RepositoryActivityDeps,
} from './repository-activities.ts';

function parsed<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) {
    throw new Error('Example value does not parse.');
  }
  return result.value;
}

const orgId = parsed(OrgId.parse('01900000-0000-7000-8000-000000000001'));
const projectId = parsed(ProjectId.parse('01900000-0000-7000-8000-000000000002'));
const commit: CommitId = parsed(parseCommitId('3b18e512dba79e4c8300dd08aeb37f8e728b8dad'));
const otherCommit: CommitId = parsed(parseCommitId('4b825dc642cb6eb9a060e54bf8d69288fbee4904'));

const repositoryRequest: RepositoryRequest = {
  orgId,
  projectId,
  startingPoint: { kind: 'empty' },
  createdAtEpochMs: Date.UTC(2026, 0, 1),
};
const recordRequest: RecordRepositoryRequest = {
  orgId,
  projectId,
  initialCommit: commit,
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
};

/** Keeps the SDK's activity log lines out of test output. */
function mockEnvironment(): MockActivityEnvironment {
  return new MockActivityEnvironment(undefined, { logger: silentLogger });
}

const unused: RepositoryActivityDeps = {
  createRepository: () => Promise.reject(new Error('not used')),
  recordRepository: () => Promise.reject(new Error('not used')),
};

function activities(deps: Partial<RepositoryActivityDeps>) {
  return createRepositoryActivities({ ...unused, ...deps });
}

/** What an activity threw, or `undefined` if it returned. */
async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('createProjectRepository', () => {
  it('returns the commit the repository was created with, passing the activity’s signal', async () => {
    let received: AbortSignal | undefined;
    const { createProjectRepository } = activities({
      createRepository: (request, signal) => {
        expect(request).toEqual(repositoryRequest);
        received = signal;
        return Promise.resolve(ok(commit));
      },
    });
    const env = mockEnvironment();
    await expect(env.run(createProjectRepository, repositoryRequest)).resolves.toBe(commit);
    expect(received).toBe(env.context.cancellationSignal);
  });

  it('fails a conflict as non-retryable, typed RepositoryConflict', async () => {
    const { createProjectRepository } = activities({
      createRepository: () =>
        Promise.resolve(err({ code: 'RepositoryConflict', message: 'Example conflict.' })),
    });
    const thrown = await thrownBy(() =>
      mockEnvironment().run(createProjectRepository, repositoryRequest),
    );
    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      type: 'RepositoryConflict',
      nonRetryable: true,
      message: 'Example conflict.',
    });
  });

  it('lets a fault through as it is, for Temporal to retry', async () => {
    const fault = new Error('example git timeout');
    const { createProjectRepository } = activities({
      createRepository: () => Promise.reject(fault),
    });
    await expect(mockEnvironment().run(createProjectRepository, repositoryRequest)).rejects.toBe(
      fault,
    );
  });
});

describe('recordProjectRepository', () => {
  it('records the repository', async () => {
    const recorded: RecordRepositoryRequest[] = [];
    const { recordProjectRepository } = activities({
      recordRepository: (request) => {
        recorded.push(request);
        return Promise.resolve(ok({ kind: 'recorded', eventSeq: 2 }));
      },
    });
    await expect(
      mockEnvironment().run(recordProjectRepository, recordRequest),
    ).resolves.toBeUndefined();
    expect(recorded).toEqual([recordRequest]);
  });

  it('accepts a repository recorded before with the same commit', async () => {
    const { recordProjectRepository } = activities({
      recordRepository: () =>
        Promise.resolve(
          ok({
            kind: 'already-recorded',
            repository: { orgId, projectId, initialCommit: commit, readyAtEpochMs: 0 },
          }),
        ),
    });
    await expect(
      mockEnvironment().run(recordProjectRepository, recordRequest),
    ).resolves.toBeUndefined();
  });

  it('fails a repository recorded with another commit as a non-retryable RepositoryConflict', async () => {
    const { recordProjectRepository } = activities({
      recordRepository: () =>
        Promise.resolve(
          ok({
            kind: 'already-recorded',
            repository: { orgId, projectId, initialCommit: otherCommit, readyAtEpochMs: 0 },
          }),
        ),
    });
    const thrown = await thrownBy(() =>
      mockEnvironment().run(recordProjectRepository, recordRequest),
    );
    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({ type: 'RepositoryConflict', nonRetryable: true });
  });

  it.each([
    { code: 'ProjectNotFound', message: 'Example: no such project.' },
    { code: 'InvalidCommitId', message: 'Example: not a commit.' },
  ] as const)('fails $code as non-retryable', async (failure) => {
    const { recordProjectRepository } = activities({
      recordRepository: () => Promise.resolve(err(failure)),
    });
    const thrown = await thrownBy(() =>
      mockEnvironment().run(recordProjectRepository, recordRequest),
    );
    expect(thrown).toMatchObject({ type: failure.code, nonRetryable: true });
  });
});
