// Turns a git bundle a person uploaded (ADR 0051), or a repository at an address they named
// (ADR 0053), into a project's repository. Either is untrusted, so git unpacks it in a scratch
// repository first, where its files are counted. Only its default branch is then fetched into a
// clean one, which holds nothing else that came along: git stores every object of a bundle, those of
// other branches and tags too, and every object a host sends, asked for or not. git checks each
// object on that second fetch, because how it checks a bundle's differs between its versions: before
// 2.46 not at all, and before 2.48 without the settings below. Once received, a bundle and a clone go
// through the same checks. The clean repository is renamed into place only while the attempt's row
// is locked, so it is there whole or not at all.
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  defaultBranchOf,
  importLimitReached,
  importRefused,
  parseCommitId,
  type CommitId,
  type ImportedFrom,
  type ImportFailureReason,
  type ImportPhase,
  type ImportRefused,
} from '@crewboard/domain';
import {
  importObjectChecks,
  importUploadPath,
  maxImportHeaderBytes,
  pathInside,
  readBundleHeader,
  repositoryPath,
  scratchRoot,
  type Git,
} from '@crewboard/git';
import {
  assertNever,
  err,
  ok,
  type ImportId,
  type OrgId,
  type ProjectId,
  type Result,
} from '@crewboard/kernel';
import { checkSource, cloneInto, type CloneDeps } from './clone-from-url.ts';
import { fetchOne, folderBytes, Refused } from './import-fetch.ts';
import { treeMeter } from './tree-meter.ts';

export interface ImportRepositoryDeps {
  /** With a timeout long enough for a whole import; other git work keeps its shorter one. */
  readonly git: Git;
  readonly reposDir: string;
  /** The most the repository may take on disk, packed: the limit uploads have too. */
  readonly maxBytes: number;
  readonly clone: CloneDeps;
}

/** Hears what the work does, and how much has been fetched. May throw to stop it. */
export type OnPhase = (phase: ImportPhase, receivedBytes?: number) => Promise<void>;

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

/** Starts the import's scratch folder over, with an empty repository to receive the objects. */
async function startScratch(
  git: Git,
  { scratch, checked }: { readonly scratch: string; readonly checked: string },
  signal: AbortSignal,
): Promise<void> {
  await remove(scratch);
  await mkdir(scratch, { recursive: true });
  await initBare(git, checked, signal);
  await packPlainly(git, checked, signal);
}

/** Brings the default branch into the scratch repository, as `incomingRef`. */
async function receive(
  deps: ImportRepositoryDeps,
  target: ImportTarget,
  from: ImportedFrom,
  onPhase: OnPhase,
  signal: AbortSignal,
): Promise<void> {
  const { git, maxBytes, clone } = deps;
  const { upload, scratch, checked } = pathsOf(deps.reposDir, target);
  switch (from.source) {
    case 'bundle': {
      await onPhase('unpacking');
      if (!(await exists(upload))) {
        throw new ImportFilesMissing();
      }
      const branch = defaultBranchOf(await readBundleHeader(upload, maxImportHeaderBytes));
      if (!branch.ok) {
        throw new Refused(branch.error.reason);
      }
      await startScratch(git, { scratch, checked }, signal);
      const incoming = `${branch.value}:${incomingRef}`;
      await fetchOne(git, { gitDir: checked, source: upload, refspec: incoming }, signal);
      return;
    }
    case 'url': {
      await onPhase('fetching', 0);
      const source = await checkSource(clone, from.url, signal);
      await startScratch(git, { scratch, checked }, signal);
      const onBytes = (bytes: number) => onPhase('fetching', bytes);
      await cloneInto(
        { git, network: clone.network, maxBytes },
        { source, gitDir: checked, ref: incomingRef, scratch, onBytes },
        signal,
      );
      return;
    }
    default:
      assertNever(from);
  }
}

/**
 * Receives the import's repository, checks it, and prepares it beside where it will live. Returns
 * the commit of `main`, or why it cannot be imported. Safe to repeat: it starts over each time.
 */
export async function prepareImport(
  deps: ImportRepositoryDeps,
  target: ImportTarget,
  from: ImportedFrom,
  onPhase: OnPhase,
  signal: AbortSignal,
): Promise<Result<CommitId, ImportRefused>> {
  const { git } = deps;
  const { checked, clean } = pathsOf(deps.reposDir, target);
  try {
    await receive(deps, target, from, onPhase, signal);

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
