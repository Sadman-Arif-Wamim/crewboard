// Turns a git bundle a person uploaded into a project's repository (ADR 0051). The bundle is
// untrusted, so git unpacks it in a scratch repository first, where its files are counted. Only its
// default branch is then fetched into a clean one, which holds nothing else of the bundle: git
// stores every object of a bundle it fetches from, those of other branches and tags too. git checks
// each object on that second fetch, because how it checks a bundle's differs between its versions:
// before 2.46 not at all, and before 2.48 without the settings below. The clean repository is renamed into place only while the attempt's row is locked, so it is there whole or not at all.
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  defaultBranchOf,
  importLimitReached,
  importRefused,
  parseCommitId,
  type CommitId,
  type ImportFailureReason,
  type ImportPhase,
  type ImportRefused,
} from '@crewboard/domain';
import {
  GitFailed,
  importObjectChecks,
  importUploadPath,
  maxImportHeaderBytes,
  pathInside,
  readBundleHeader,
  repositoryPath,
  scratchRoot,
  type Git,
} from '@crewboard/git';
import { err, ok, type ImportId, type OrgId, type ProjectId, type Result } from '@crewboard/kernel';
import { treeMeter } from './tree-meter.ts';

export interface ImportRepositoryDeps {
  /** With a timeout long enough for a whole import; other git work keeps its shorter one. */
  readonly git: Git;
  readonly reposDir: string;
  /** The most the repository may take on disk, packed: the limit uploads have too. */
  readonly maxBytes: number;
}

export interface ImportTarget {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly importId: ImportId;
}

/** Neither the prepared repository nor one in place exists: something removed the files. */
export class ImportFilesMissing extends Error {
  override readonly name = 'ImportFilesMissing';

  constructor() {
    super('The files of this import are gone.');
  }
}

/** Ends the work with a reason for the person; thrown inside this module only. */
class Refused extends Error {
  readonly reason: ImportFailureReason;

  constructor(reason: ImportFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

const incomingRef = 'refs/heads/incoming';

/** The import's scratch folder. Its name holds both IDs, so the sweep can look the attempt up. */
export function importScratchName(target: Pick<ImportTarget, 'orgId' | 'importId'>): string {
  return `import-${target.orgId}-${target.importId}`;
}

function pathsOf(reposDir: string, target: ImportTarget) {
  const scratch = pathInside(scratchRoot(reposDir), importScratchName(target));
  return {
    upload: importUploadPath(reposDir, target.orgId, target.importId),
    scratch,
    checked: join(scratch, 'checked.git'),
    clean: join(scratch, 'clean.git'),
    final: repositoryPath(reposDir, target.orgId, target.projectId),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const remove = (path: string) => rm(path, { recursive: true, force: true });

/**
 * Why git would not take the objects, if the bundle is to blame. A shallow clone's bundle lacks the
 * commits it was cut at. A full disk is the server's fault, and may have room at the next try.
 */
function refusedFetch(error: unknown): unknown {
  if (!(error instanceof GitFailed) || /No space left|quota exceeded/i.test(error.stderr)) {
    return error;
  }
  const isCutOff = /did not send all necessary objects|Failed to traverse parents/i;
  return new Refused(isCutOff.test(error.stderr) ? 'shallow_history' : 'damaged');
}

/** One thread, so git rebuilds one of the bundle's files in memory at a time, not one per core. */
const oneThread = ['-c', 'pack.threads=1'];

/**
 * Keeps git from loading several large files at once to look for a smaller way to store them, when
 * it packs what is fetched from `gitDir`. A setting of that repository, because git passes none of
 * a fetch's own settings to the side it fetches from.
 */
async function packPlainly(git: Git, gitDir: string, signal: AbortSignal): Promise<void> {
  await git.run([`--git-dir=${gitDir}`, 'config', 'pack.window', '0'], { signal });
  await git.run([`--git-dir=${gitDir}`, 'config', 'pack.threads', '1'], { signal });
}

/** Makes an empty bare repository without the sample hooks and files a template would add. */
async function initBare(git: Git, path: string, signal: AbortSignal): Promise<void> {
  const options = ['--bare', '--quiet', '--template=', '--initial-branch=main'];
  await git.run(['init', ...options, '--object-format=sha1', path], { signal });
}

/** Fetches one ref, and no tag, into `gitDir`, keeping what arrives as one pack. */
async function fetchOne(
  git: Git,
  input: { gitDir: string; source: string; refspec: string; settings?: readonly string[] },
  signal: AbortSignal,
): Promise<void> {
  const settings = ['-c', 'fetch.unpackLimit=1', ...oneThread, ...(input.settings ?? [])];
  const options = ['--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules'];
  const at = `--git-dir=${input.gitDir}`;
  try {
    await git.run([at, ...settings, 'fetch', ...options, input.source, input.refspec], { signal });
  } catch (error) {
    throw refusedFetch(error);
  }
}

/** Refuses a tree that is too large checked out, reading only as much of its listing as it must. */
async function checkFiles(git: Git, gitDir: string, signal: AbortSignal): Promise<void> {
  const meter = treeMeter();
  let reached: ImportFailureReason | undefined;
  // -t lists folders too, so a tree of nothing but folders is counted rather than walked in silence.
  await git.run([`--git-dir=${gitDir}`, 'ls-tree', '-r', '-t', '-l', '-z', incomingRef], {
    signal,
    onOutput: (chunk) => {
      reached ??= importLimitReached({ kind: 'files', ...meter.read(chunk) });
      return reached === undefined;
    },
  });
  if (reached !== undefined) {
    throw new Refused(reached);
  }
}

async function folderBytes(path: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      bytes += (await stat(join(entry.parentPath, entry.name))).size;
    }
  }
  return bytes;
}

/**
 * Checks the import's upload and prepares its repository beside where it will live. Returns the
 * commit of `main`, or why the bundle cannot be imported. Safe to repeat: it starts over each time.
 * `onPhase` hears what it does, and may throw to stop it.
 */
export async function prepareImport(
  deps: ImportRepositoryDeps,
  target: ImportTarget,
  onPhase: (phase: ImportPhase) => Promise<void>,
  signal: AbortSignal,
): Promise<Result<CommitId, ImportRefused>> {
  const { git } = deps;
  const { upload, scratch, checked, clean } = pathsOf(deps.reposDir, target);
  try {
    await onPhase('unpacking');
    if (!(await exists(upload))) {
      throw new ImportFilesMissing();
    }
    const branch = defaultBranchOf(await readBundleHeader(upload, maxImportHeaderBytes));
    if (!branch.ok) {
      return branch;
    }
    await remove(scratch);
    await mkdir(scratch, { recursive: true });
    await initBare(git, checked, signal);
    await packPlainly(git, checked, signal);
    const incoming = `${branch.value}:${incomingRef}`;
    await fetchOne(git, { gitDir: checked, source: upload, refspec: incoming }, signal);

    await onPhase('checking');
    await checkFiles(git, checked, signal);

    await onPhase('finishing');
    await initBare(git, clean, signal);
    const main = `${incomingRef}:refs/heads/main`;
    const settings = importObjectChecks;
    await fetchOne(git, { gitDir: clean, source: checked, refspec: main, settings }, signal);
    await remove(checked);
    const bytes = await folderBytes(join(clean, 'objects'));
    if (importLimitReached({ kind: 'pack', bytes, maxBytes: deps.maxBytes }) !== undefined) {
      throw new Refused('too_large');
    }
    const tip = [`--git-dir=${clean}`, 'rev-parse', '--verify', 'refs/heads/main^{commit}'];
    const commit = parseCommitId((await git.run(tip, { signal })).trim());
    if (!commit.ok) {
      throw new Error('git rev-parse printed something other than a commit ID.');
    }
    return ok(commit.value);
  } catch (error) {
    if (error instanceof Refused) {
      return err(importRefused(error.reason));
    }
    throw error;
  }
}

/**
 * Renames the prepared repository into place. Call it only while holding the project's lock, with
 * no repository recorded: whatever is there then is a leftover of an attempt whose record failed.
 * Safe to repeat: once renamed, there is nothing left to do.
 */
export async function placeImport(
  deps: Pick<ImportRepositoryDeps, 'reposDir'>,
  target: ImportTarget,
): Promise<void> {
  const { clean, final } = pathsOf(deps.reposDir, target);
  if (await exists(join(clean, 'HEAD'))) {
    await remove(final);
    await mkdir(dirname(final), { recursive: true });
    await rename(clean, final);
    return;
  }
  if (!(await exists(join(final, 'HEAD')))) {
    throw new ImportFilesMissing();
  }
}

/** Removes a repository that was put in place but never recorded; under the same lock. */
export async function removeUnrecordedRepository(
  deps: Pick<ImportRepositoryDeps, 'reposDir'>,
  target: ImportTarget,
): Promise<void> {
  await remove(pathsOf(deps.reposDir, target).final);
}

/** Removes the import's upload and scratch folder, once it has ended. */
export async function discardImportFiles(
  deps: Pick<ImportRepositoryDeps, 'reposDir'>,
  target: ImportTarget,
): Promise<void> {
  const { upload, scratch } = pathsOf(deps.reposDir, target);
  await remove(scratch);
  await remove(upload);
}
