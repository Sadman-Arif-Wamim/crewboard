// Reads what a project's main holds into a summary (ADR 0055), from the bare repository: the listing
// once, as a stream, then the few files at the top that say something about the project. No file is
// checked out and nothing of the project's is run. Names and texts are untrusted.
import {
  chooseReadme,
  findInstallTool,
  findTestCommand,
  folderTreeDrawer,
  languageMeter,
  readmeStart,
  summaryPipeline,
  testCommandFileOf,
  testCommandTexts,
  type CommitId,
  type ProjectSummary,
  type SummaryPipeline,
  type SummaryReadme,
} from '@crewboard/domain';
import { repositoryPath, type Git } from '@crewboard/git';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import { readPipelineAt } from '../pipelines/read-pipeline.ts';
import { nulEntries } from './nul-entries.ts';

export interface SummaryDeps {
  /** With a time limit of its own: a large listing may outlast other git work. */
  readonly git: Git;
  readonly reposDir: string;
}

export interface SummaryRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
}

/** Twice what an import may bring: merges can add more, but not without end. */
export const maxSummaryFiles = 500_000;
/** Longer than the names the tree looks at, so a cut path still counts in the right folder. */
const maxEntryBytes = 8 * 1024;
/** Larger ones are not read: git holds a whole file in memory to print any of it. */
const maxReadmeFileBytes = 1024 * 1024;
const maxOtherFileBytes = 256 * 1024;

/** A file at the project's top, kept under its name or, for .NET's files, under `*.sln` and such. */
interface TopFile {
  readonly mode: string;
  readonly object: string;
  readonly bytes: number;
}

const tab = 9;
const linkMode = '120000';
const isRegular = ({ mode }: TopFile) => mode.startsWith('100');

const looksLikeReadme = (name: string) => chooseReadme([name]) !== undefined;

/** Reads every file's name and size on `commit`. */
async function readListing(
  { git }: SummaryDeps,
  gitDir: string,
  commit: CommitId,
  signal: AbortSignal,
) {
  const tree = folderTreeDrawer();
  const languages = languageMeter();
  const top = new Map<string, TopFile>();
  let files = 0;
  let isPartial = false;
  const entries = nulEntries(maxEntryBytes, (entry) => {
    if (files === maxSummaryFiles) {
      isPartial = true;
      return;
    }
    files += 1;
    // "<mode> <type> <object> <size>\t<path>": the size is padded with spaces, and - for a submodule.
    const end = entry.indexOf(tab);
    const [mode = '', , object = '', size = ''] = entry.toString('latin1', 0, end).split(/ +/);
    const path = entry.toString('utf8', end + 1);
    const bytes = size === '-' ? 0 : Number(size);
    tree.add(path);
    if (mode.startsWith('100')) {
      languages.add(path, bytes);
    }
    const name = path.includes('/')
      ? undefined
      : (testCommandFileOf(path) ?? (looksLikeReadme(path) ? path : undefined));
    // Files of .NET share a name here, and a link among them hides none that is a file.
    const other = name === undefined ? undefined : top.get(name);
    if (name !== undefined && (other === undefined || !isRegular(other))) {
      top.set(name, { mode, object, bytes });
    }
  });
  await git.run([`--git-dir=${gitDir}`, 'ls-tree', '-r', '-l', '-z', commit], {
    signal,
    onOutput: (chunk) => {
      entries.read(chunk);
      return !isPartial;
    },
  });
  return { tree: { ...tree.finish(), isPartial }, languages: languages.shares(), top };
}

/** Reads a file whole; undefined if it is not UTF-8. */
async function readText(
  { git }: SummaryDeps,
  gitDir: string,
  { object, bytes }: TopFile,
  signal: AbortSignal,
): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let read = 0;
  await git.run([`--git-dir=${gitDir}`, 'cat-file', 'blob', object], {
    signal,
    onOutput: (chunk) => {
      chunks.push(chunk);
      read += chunk.length;
      return read <= bytes;
    },
  });
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
}

async function readReadme(
  deps: SummaryDeps,
  gitDir: string,
  top: ReadonlyMap<string, TopFile>,
  signal: AbortSignal,
): Promise<SummaryReadme | null> {
  const name = chooseReadme([...top.keys()]);
  const file = name === undefined ? undefined : top.get(name);
  if (name === undefined || file === undefined) {
    return null;
  }
  if (file.mode === linkMode) {
    return { kind: 'omitted', file: name, reason: 'link' };
  }
  // A submodule by that name.
  if (!isRegular(file)) {
    return null;
  }
  return file.bytes > maxReadmeFileBytes
    ? { kind: 'omitted', file: name, reason: 'too_large' }
    : readmeStart(name, await readText(deps, gitDir, file, signal));
}

async function readPipelineCommands(
  deps: SummaryDeps,
  request: SummaryRequest,
  commit: CommitId,
  signal: AbortSignal,
): Promise<SummaryPipeline> {
  const at = await readPipelineAt(deps, request, commit, signal);
  if (at.kind === 'invalid') {
    return { source: 'invalid' };
  }
  const commands = at.pipeline.stages.flatMap((stage) =>
    stage.kind === 'agent' && stage.testCommand !== undefined ? [stage.testCommand] : [],
  );
  return summaryPipeline(at.kind, commands);
}

/** Summarizes the project at `commit`. Throws when git cannot read the repository in time. */
export async function readSummary(
  deps: SummaryDeps,
  request: SummaryRequest,
  commit: CommitId,
  signal: AbortSignal,
): Promise<ProjectSummary> {
  const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
  const { tree, languages, top } = await readListing(deps, gitDir, commit, signal);
  const regular = new Map([...top].filter(([, file]) => isRegular(file)));
  const names = new Set(regular.keys());
  const texts = new Map<string, string>();
  for (const name of testCommandTexts) {
    const file = regular.get(name);
    const text =
      file === undefined || file.bytes > maxOtherFileBytes
        ? undefined
        : await readText(deps, gitDir, file, signal);
    if (text !== undefined) {
      texts.set(name, text);
    }
  }
  return {
    tree: { ...tree, folders: [...tree.folders] },
    languages: [...languages],
    test: findTestCommand({ names, texts }) ?? null,
    install: findInstallTool({ names }) ?? null,
    pipeline: await readPipelineCommands(deps, request, commit, signal),
    readme: await readReadme(deps, gitDir, top, signal),
  };
}
