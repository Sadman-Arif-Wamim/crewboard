// Where crewboard keeps its repositories on disk (ADR 0025). The worker creates them there, and
// the server reads them to hand runners bundles (ADR 0028), so both build paths here.
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { OrgId, ProjectId } from '@crewboard/kernel';

/** `parts` resolved inside `root`, refusing anything that would land elsewhere. */
export function pathInside(root: string, ...parts: readonly string[]): string {
  const base = resolve(root);
  const path = resolve(base, ...parts);
  const fromBase = relative(base, path);
  const leaves =
    fromBase === '' ||
    fromBase === '..' ||
    fromBase.startsWith(`..${sep}`) ||
    isAbsolute(fromBase) ||
    fromBase !== join(...parts);
  if (leaves) {
    throw new Error('A repository or seed path would leave its folder.');
  }
  return path;
}

/**
 * Where a project's bare repository lives: `<reposDir>/<org_id>/<project_id>.git`. Built only
 * from parsed IDs, which are UUIDs, and checked to stay inside `reposDir` all the same.
 */
export function repositoryPath(reposDir: string, orgId: OrgId, projectId: ProjectId): string {
  return pathInside(reposDir, orgId, `${projectId}.git`);
}
