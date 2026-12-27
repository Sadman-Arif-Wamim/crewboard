// Reads the pipeline a ticket starts with from its project's repository (ADR 0033): the file at the
// commit main points to, or the default pipeline when there is none. The file is untrusted input:
// its size is checked before git prints it, and the pipeline's own rules after.
import { maxBlockReasonLength } from '@crewboard/app';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { repositoryPath, type Git } from '@crewboard/git';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import {
  defaultPipeline,
  maxPipelineFileBytes,
  parsePipelineFile,
  pipelineSpecPath,
  type PipelineProblem,
  type PipelineSpec,
} from '@crewboard/pipeline-spec';
import { plannedStages, type PlannedStage } from './planned-stages.ts';

export interface PipelineRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
}

export type PreparedPipeline =
  | {
      readonly kind: 'ready';
      /** Where the ticket's work starts. */
      readonly baseCommit: CommitId;
      readonly stages: readonly PlannedStage[];
    }
  /** The file breaks the rules; `reason` says how, and may quote it. */
  | { readonly kind: 'invalid'; readonly reason: string };

function invalid(problems: readonly PipelineProblem[]): PreparedPipeline {
  const listed = problems.map(({ path, message }) =>
    path === '' ? message : `${path}: ${message}`,
  );
  const reason = `${pipelineSpecPath} is not a valid pipeline. ${listed.join(' ')}`;
  return { kind: 'invalid', reason: reason.slice(0, maxBlockReasonLength) };
}

/** The commit the project's `main` points to. Throws when git cannot read it. */
export async function readMainCommit(
  deps: { readonly git: Git; readonly reposDir: string },
  request: PipelineRequest,
  signal: AbortSignal,
): Promise<CommitId> {
  const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
  const main = parseCommitId(
    (
      await deps.git.run(
        [`--git-dir=${gitDir}`, 'rev-parse', '--verify', 'refs/heads/main^{commit}'],
        {
          signal,
        },
      )
    ).trim(),
  );
  if (!main.ok) {
    throw new Error(main.error.message);
  }
  return main.value;
}

/** The pipeline at a commit: the project's own file, or the default one when there is none. */
export type PipelineAt =
  | { readonly kind: 'default' | 'file'; readonly pipeline: PipelineSpec }
  /** The file breaks the rules. */
  | { readonly kind: 'invalid'; readonly problems: readonly PipelineProblem[] };

const refused = (message: string): PipelineAt => ({
  kind: 'invalid',
  problems: [{ path: '', message }],
});

/** Reads the pipeline at `commit`. Throws when git cannot read the repository. */
export async function readPipelineAt(
  deps: { readonly git: Git; readonly reposDir: string },
  request: PipelineRequest,
  commit: CommitId,
  signal: AbortSignal,
): Promise<PipelineAt> {
  const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
  const run = (...args: readonly string[]) =>
    deps.git.run([`--git-dir=${gitDir}`, ...args], { signal });
  // "<mode> <type> <object> <size>\t<path>", or nothing when the commit has no such file.
  const entry = (await run('ls-tree', '--long', commit, '--', pipelineSpecPath)).trim();
  if (entry === '') {
    return { kind: 'default', pipeline: defaultPipeline };
  }
  const [mode = '', , object = '', size = ''] = entry.split(/\s+/);
  if (!mode.startsWith('100')) {
    return refused('It must be a file, not a folder or a link.');
  }
  if (Number(size) > maxPipelineFileBytes) {
    return refused(`A pipeline file must be at most ${String(maxPipelineFileBytes / 1024)} KiB.`);
  }
  const pipeline = parsePipelineFile(await run('cat-file', 'blob', object));
  return pipeline.ok
    ? { kind: 'file', pipeline: pipeline.value }
    : { kind: 'invalid', problems: pipeline.error };
}

/** Throws when git cannot read the repository, for Temporal to try again. */
export async function readPipeline(
  deps: { readonly git: Git; readonly reposDir: string },
  request: PipelineRequest,
  signal: AbortSignal,
): Promise<PreparedPipeline> {
  const baseCommit = await readMainCommit(deps, request, signal);
  const at = await readPipelineAt(deps, request, baseCommit, signal);
  return at.kind === 'invalid'
    ? invalid(at.problems)
    : { kind: 'ready', baseCommit, stages: plannedStages(at.pipeline) };
}
