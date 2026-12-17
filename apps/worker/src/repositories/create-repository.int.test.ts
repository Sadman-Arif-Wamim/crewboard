// Real git against temporary folders: no database or Temporal, so this runs anywhere git does.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { emptyStartingPoint, type StartingPoint } from '@crewboard/domain';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGit, repositoryPath, type Git } from '@crewboard/git';
import {
  createRepository,
  seedsDir,
  type CreateRepositoryDeps,
  type RepositoryRequest,
} from './create-repository.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(25),
);
/** 2027-01-15T08:00:00.000Z, as the project's creation time. */
const createdAtEpochMs = 1_800_000_000_000;
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const signal = (): AbortSignal => AbortSignal.timeout(20_000);

let reposDir: string;
let git: Git;
let deps: CreateRepositoryDeps;

beforeEach(async () => {
  reposDir = await mkdtemp(join(tmpdir(), 'crewboard-repos-'));
  git = createGit({ timeoutMs: 20_000, host: process.env });
  deps = { git, reposDir, seedsDir };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(reposDir, { recursive: true, force: true });
});

function aRequest(startingPoint: StartingPoint = emptyStartingPoint): RepositoryRequest {
  return {
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    startingPoint,
    createdAtEpochMs,
  };
}

/** Runs git against the request's repository, as a test would by hand. */
async function inRepository(request: RepositoryRequest, ...args: string[]): Promise<string> {
  const gitDir = repositoryPath(reposDir, request.orgId, request.projectId);
  return (await git.run([`--git-dir=${gitDir}`, ...args], { signal: signal() })).trim();
}

async function created(request: RepositoryRequest, inDeps = deps): Promise<string> {
  const outcome = await createRepository(inDeps, request, signal());
  if (!outcome.ok) {
    throw new Error(outcome.error.message);
  }
  return outcome.value;
}

describe('createRepository', () => {
  it('creates a bare repository with one commit on main, made by crewboard when the project was', async () => {
    const request = aRequest();
    const commit = await created(request);

    expect(await inRepository(request, 'rev-parse', 'refs/heads/main')).toBe(commit);
    expect(await inRepository(request, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    expect(await inRepository(request, 'rev-parse', '--is-bare-repository')).toBe('true');
    expect(await inRepository(request, 'rev-list', '--count', 'main')).toBe('1');
    expect(
      await inRepository(
        request,
        'log',
        '-1',
        '--format=%T|%an <%ae>|%cn <%ce>|%at|%ct|%s',
        'main',
      ),
    ).toBe(
      `${emptyTree}|crewboard <crewboard@crewboard.invalid>|crewboard <crewboard@crewboard.invalid>|1800000000|1800000000|Start the project with an empty repository`,
    );
  });

  it('puts each repository at <org_id>/<project_id>.git, with no sample hooks', async () => {
    const request = aRequest();
    await created(request);
    const gitDir = repositoryPath(reposDir, request.orgId, request.projectId);
    expect(gitDir).toBe(join(reposDir, request.orgId, `${request.projectId}.git`));
    expect(gitDir.startsWith(reposDir + sep)).toBe(true);
    await expect(readdir(join(gitDir, 'hooks'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts a seeded project with exactly the seed’s files', async () => {
    const request = aRequest({ kind: 'seed', seed: 'node-starter' });
    await created(request);
    expect(
      (await inRepository(request, 'ls-tree', '-r', '--name-only', 'main')).split('\n'),
    ).toEqual([
      '.gitignore',
      'README.md',
      'package.json',
      'src/greeting.js',
      'test/greeting.test.js',
    ]);
    expect(await inRepository(request, 'log', '-1', '--format=%s', 'main')).toBe(
      'Start the project from the node-starter seed',
    );
  });

  it('returns the same commit when it runs again, and leaves main where it was', async () => {
    const request = aRequest({ kind: 'seed', seed: 'node-starter' });
    const first = await created(request);
    expect(await created(request)).toBe(first);
    expect(await inRepository(request, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('makes the same commit for the same project in another folder', async () => {
    const request = aRequest({ kind: 'seed', seed: 'node-starter' });
    const elsewhere = await mkdtemp(join(tmpdir(), 'crewboard-repos-'));
    try {
      expect(await created(request, { ...deps, reposDir: elsewhere })).toBe(await created(request));
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('gives exactly one commit to two runs at the same time', async () => {
    const request = aRequest();
    const [first, second] = await Promise.all([created(request), created(request)]);
    expect(second).toBe(first);
    expect(await inRepository(request, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('accepts a main that holds its commit with later work on top, and keeps that work', async () => {
    const request = aRequest();
    const first = await created(request);
    const tree = await inRepository(request, 'rev-parse', `${first}^{tree}`);
    const later = await inRepository(request, 'commit-tree', tree, '-p', first, '-m', 'Later work');
    await inRepository(request, 'update-ref', 'refs/heads/main', later);

    expect(await created(request)).toBe(first);
    expect(await inRepository(request, 'rev-parse', 'refs/heads/main')).toBe(later);
  });

  it('reports a conflict, and changes nothing, when main does not hold its commit', async () => {
    const request = aRequest();
    await created(request);
    const unrelated = await inRepository(request, 'commit-tree', emptyTree, '-m', 'Unrelated');
    await inRepository(request, 'update-ref', 'refs/heads/main', unrelated);

    expect(await createRepository(deps, request, signal())).toEqual({
      ok: false,
      error: {
        code: 'RepositoryConflict',
        message: 'The repository’s main branch does not hold the first commit crewboard made.',
      },
    });
    expect(await inRepository(request, 'rev-parse', 'refs/heads/main')).toBe(unrelated);
  });

  it('ignores the identity and configuration of the worker’s environment', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Someone Else');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'someone@example.com');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'user.name=Someone Else'");
    const request = aRequest();
    const outside = createGit({ timeoutMs: 20_000, host: process.env });
    await created(request, { ...deps, git: outside });
    expect(await inRepository(request, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'main')).toBe(
      'crewboard <crewboard@crewboard.invalid>|crewboard <crewboard@crewboard.invalid>',
    );
  });

  it('stops when its signal aborts', async () => {
    const stop = new AbortController();
    stop.abort(new Error('Example abort.'));
    await expect(createRepository(deps, aRequest(), stop.signal)).rejects.toThrow('Example abort.');
  });

  it('stops a git command that runs past its timeout', async () => {
    const hurried = createGit({ timeoutMs: 1, host: process.env });
    await expect(
      createRepository({ ...deps, git: hurried }, aRequest(), signal()),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
