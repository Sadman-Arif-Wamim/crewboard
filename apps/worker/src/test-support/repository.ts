// A project's real repository in a temporary folder, for tests that merge into it.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { emptyStartingPoint, parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit, repositoryPath, type Git } from '@crewboard/git';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import { createRepository, seedsDir } from '../repositories/create-repository.ts';

const signal = () => AbortSignal.timeout(20_000);

export interface TestRepository {
  readonly git: Git;
  readonly reposDir: string;
  /** The first commit on `main`, which is empty. */
  readonly first: CommitId;
  /** Runs git in the repository, as a person would by hand; answers what it printed, trimmed. */
  run(...args: readonly string[]): Promise<string>;
  /** Writes `files` on top of `base`, as one commit on no branch. */
  commit(files: Readonly<Record<string, string>>, base: CommitId): Promise<CommitId>;
  remove(): Promise<void>;
}

/** The commit ID git printed. */
export function commitIdOf(text: string): CommitId {
  const commit = parseCommitId(text.trim());
  if (!commit.ok) {
    throw new Error(commit.error.message);
  }
  return commit.value;
}

export async function aRepository(project: {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
}): Promise<TestRepository> {
  const git = createGit({ timeoutMs: 20_000, host: process.env });
  const root = await mkdtemp(join(tmpdir(), 'crewboard-project-'));
  const reposDir = join(root, 'repos');
  const created = await createRepository(
    { git, reposDir, seedsDir },
    { ...project, startingPoint: emptyStartingPoint, createdAtEpochMs: 1_800_000_000_000 },
    signal(),
  );
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  const gitDir = repositoryPath(reposDir, project.orgId, project.projectId);
  return {
    ...{ git, reposDir, first: created.value },
    run: async (...args) =>
      (await git.run([`--git-dir=${gitDir}`, ...args], { signal: signal() })).trim(),
    commit: async (files, base) => {
      const folder = await mkdtemp(join(root, 'work-'));
      const tree = join(folder, 'tree');
      await mkdir(tree);
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(tree, path)), { recursive: true });
        await writeFile(join(tree, path), text);
      }
      const env = { GIT_INDEX_FILE: join(folder, 'index') };
      const run = (...args: readonly string[]) =>
        git.run([`--git-dir=${gitDir}`, `--work-tree=${tree}`, ...args], {
          env,
          signal: signal(),
        });
      await run('read-tree', base);
      await run('-c', 'core.autocrlf=false', 'add', '--', ...Object.keys(files));
      const written = (await run('write-tree')).trim();
      return commitIdOf(await run('commit-tree', written, '-p', base, '-m', 'Example work'));
    },
    remove: () => rm(root, { recursive: true, force: true }),
  };
}
