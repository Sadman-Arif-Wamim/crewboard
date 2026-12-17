// Real git on temporary repositories: no database or Temporal, so this runs anywhere git does.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGit, repositoryPath } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import { systemIdGenerator } from '@crewboard/kernel/system';
import { defaultPipeline, defaultPipelineFile, pipelineSpecPath } from '@crewboard/pipeline-spec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { plannedStages } from './planned-stages.ts';
import { readPipeline } from './read-pipeline.ts';

const git = createGit({ timeoutMs: 20_000, host: process.env });
const signal = () => AbortSignal.timeout(20_000);

let root: string;
let request: { readonly orgId: OrgId; readonly projectId: ProjectId };
let work: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-read-pipeline-'));
  request = {
    orgId: OrgId.generate(systemIdGenerator),
    projectId: ProjectId.generate(systemIdGenerator),
  };
  work = join(root, 'work');
  await git.run(['init', '--quiet', '--initial-branch=main', work], { signal: signal() });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const inWork = async (...args: string[]) =>
  (await git.run(args, { cwd: work, signal: signal() })).trim();

/** Commits what the work folder holds to the project's main; answers the commit. */
async function commitToMain(): Promise<string> {
  await inWork('add', '--all');
  await inWork('commit', '--quiet', '--allow-empty', '-m', 'Example work');
  const gitDir = repositoryPath(join(root, 'repos'), request.orgId, request.projectId);
  await mkdir(dirname(gitDir), { recursive: true });
  await git.run(['init', '--bare', '--quiet', '--initial-branch=main', gitDir], {
    signal: signal(),
  });
  await inWork('push', '--quiet', gitDir, 'main');
  return inWork('rev-parse', 'HEAD');
}

async function writePipeline(text: string): Promise<void> {
  const path = join(work, pipelineSpecPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const read = () => readPipeline({ git, reposDir: join(root, 'repos') }, request, signal());

describe('readPipeline', () => {
  it('answers the default pipeline, with main’s commit, when the repository has no file', async () => {
    const baseCommit = await commitToMain();
    expect(await read()).toEqual({
      kind: 'ready',
      baseCommit,
      stages: plannedStages(defaultPipeline),
    });
    expect(plannedStages(defaultPipeline).map((stage) => stage.role)).toEqual([
      'build',
      'qa',
      'human',
      'merge',
    ]);
  });

  it('answers the repository’s own pipeline, as it is at main', async () => {
    const [build, , review] = defaultPipelineFile.stages;
    await writePipeline(JSON.stringify({ version: 1, stages: [build, review] }));
    const baseCommit = await commitToMain();
    expect(await read()).toMatchObject({
      kind: 'ready',
      baseCommit,
      stages: [
        { name: build?.name, role: 'build', timeoutMs: (build?.timeout_minutes ?? 0) * 60_000 },
        { name: review?.name, role: 'human' },
      ],
    });
  });

  it('answers what is wrong with an invalid file, cut to what a ticket keeps', async () => {
    await writePipeline('{ "version": 2, "stages": [] }');
    await commitToMain();
    expect(await read()).toEqual({
      kind: 'invalid',
      reason: expect.stringMatching(
        /^\.crewboard\/pipeline\.json is not a valid pipeline\. version: version must be 1\. stages: /,
      ) as unknown,
    });
    const unknown = Object.fromEntries(
      Array.from({ length: 200 }, (_, n) => [`unknown_${String(n)}`, 1]),
    );
    await writePipeline(JSON.stringify(unknown));
    await commitToMain();
    const cut = await read();
    expect(cut.kind === 'invalid' && cut.reason).toHaveLength(1_000);
  });

  it('refuses a file over the limit without reading it, and a folder in its place', async () => {
    await writePipeline(' '.repeat(64 * 1024 + 1));
    await commitToMain();
    expect(await read()).toMatchObject({
      kind: 'invalid',
      reason: expect.stringContaining('64 KiB') as unknown,
    });
    await rm(join(work, pipelineSpecPath));
    await mkdir(join(work, pipelineSpecPath));
    await writeFile(join(work, pipelineSpecPath, 'example'), '');
    await commitToMain();
    expect(await read()).toMatchObject({
      kind: 'invalid',
      reason: expect.stringContaining('not a folder or a link') as unknown,
    });
  });

  // Creating a symbolic link needs a privilege most Windows accounts lack.
  it.skipIf(process.platform === 'win32')('refuses a link in the file’s place', async () => {
    await mkdir(join(work, '.crewboard'));
    await symlink('../elsewhere.json', join(work, pipelineSpecPath));
    await commitToMain();
    expect(await read()).toMatchObject({ kind: 'invalid' });
  });

  it('throws when the repository is not there, for Temporal to try again', async () => {
    await expect(read()).rejects.toMatchObject({ name: 'GitFailed' });
  });
});
