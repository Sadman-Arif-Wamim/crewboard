/**
 * The `-c` settings for fetching a repository from outside. git checks every object, and an import
 * stops at whatever it calls an error or a warning, except three warnings-only checks: mistakes that
 * old tools made, in repositories people still use, and that change nothing about what git does with
 * the object (ADR 0051). None is about a path, a `.git` name, a symlink or `.gitmodules`: those
 * checks protect whoever checks the files out, and stay strict.
 */
export const importObjectChecks: readonly string[] = [
  '-c',
  'fetch.fsckObjects=true',
  ...['zeroPaddedFilemode', 'badTimezone', 'missingSpaceBeforeDate'].flatMap((check) => [
    '-c',
    `fetch.fsck.${check}=warn`,
  ]),
];
