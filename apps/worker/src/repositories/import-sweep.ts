// Removes what a crash left in the repositories folder (ADR 0051): uploads no import will read, and
// scratch folders nobody works in any more. Every worker instance runs it; removing twice is harmless.
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { importLifetimeMs } from '@crewboard/domain';
import { scratchRoot, uploadsRoot } from '@crewboard/git';
import { OrgId, type Clock } from '@crewboard/kernel';

/** Everything here is written to all along, so what nobody has touched for this long is left over. */
const leftOverAfterMs = importLifetimeMs;

export interface ImportSweepDeps {
  readonly reposDir: string;
  /** The organization's imports that have not ended. */
  readonly runningImports: (orgId: OrgId, signal: AbortSignal) => Promise<ReadonlySet<string>>;
  readonly clock: Clock;
}

/** `import-<org_id>-<import_id>`, as importScratchName writes it. */
const scratchName = /^import-(?<org>[0-9a-f-]{36})-(?<import>[0-9a-f-]{36})$/;
/** `<import_id>.bundle`, or the name a file has while it is still arriving. */
const uploadName = /^(?<import>[0-9a-f-]{36})\.bundle$/;

async function namesIn(folder: string): Promise<readonly string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    // Nothing has been imported yet.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function isLeftOver(path: string, clock: Clock): Promise<boolean> {
  try {
    return (await stat(path)).mtimeMs < clock.nowEpochMs() - leftOverAfterMs;
  } catch {
    // It went away meanwhile: its own work removed it.
    return false;
  }
}

/** One sweep. Returns how many uploads and scratch folders it removed. */
export async function sweepImportFiles(
  deps: ImportSweepDeps,
  signal: AbortSignal,
): Promise<{ readonly uploads: number; readonly scratch: number }> {
  const isRunning = async (org: string | undefined, importId: string | undefined) => {
    const orgId = OrgId.parse(org ?? '');
    return (
      orgId.ok &&
      importId !== undefined &&
      (await deps.runningImports(orgId.value, signal)).has(importId)
    );
  };
  const sweep = async (path: string, org: string | undefined, importId: string | undefined) => {
    signal.throwIfAborted();
    if (!(await isLeftOver(path, deps.clock)) || (await isRunning(org, importId))) {
      return 0;
    }
    await rm(path, { recursive: true, force: true });
    return 1;
  };

  let uploads = 0;
  for (const org of await namesIn(uploadsRoot(deps.reposDir))) {
    const folder = join(uploadsRoot(deps.reposDir), org);
    for (const name of await namesIn(folder)) {
      uploads += await sweep(join(folder, name), org, uploadName.exec(name)?.groups?.['import']);
    }
  }
  let scratch = 0;
  for (const name of await namesIn(scratchRoot(deps.reposDir))) {
    const ids = scratchName.exec(name)?.groups;
    scratch += await sweep(join(scratchRoot(deps.reposDir), name), ids?.['org'], ids?.['import']);
  }
  return { uploads, scratch };
}
