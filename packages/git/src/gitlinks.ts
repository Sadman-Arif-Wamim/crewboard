// A gitlink is a tree's entry for another repository: a submodule. git runs commands inside a
// submodule's folder with that folder's own configuration, which an agent can write, so no run may
// add one or move one (ADR 0045). Those a project already has are left alone.

/** The arguments that make `git diff` or `git diff-tree` print what `changedGitlinks` reads. */
export const rawDiffArguments = ['--raw', '-z', '--no-abbrev', '--no-renames'] as const;

/** A raw diff takes about 100 bytes and a path for each file: enough for some 100,000 files. */
export const maxRawDiffBytes = 16 * 1024 * 1024;

const gitlinkMode = '160000';

/** The paths a raw diff adds as gitlinks, or points at another commit. Removing one is allowed. */
export function changedGitlinks(rawDiff: string): readonly string[] {
  const fields = rawDiff.split('\0');
  const paths: string[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, newMode] = (fields[at] ?? '').split(' ');
    const path = fields[at + 1];
    if (newMode === gitlinkMode && path !== undefined) {
      paths.push(path);
    }
  }
  return paths;
}
