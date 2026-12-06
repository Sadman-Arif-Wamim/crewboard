/** The machine running the check: details that must never appear in a committed file. */
export interface LocalIdentity {
  readonly hostname: string;
  readonly username: string;
}

export type PrivateDetailKind = 'hostname' | 'username' | 'absolute-path';

/** One line that holds a private detail. The detail itself is never repeated. */
export interface PrivateDetail {
  readonly line: number;
  readonly kind: PrivateDetailKind;
}

// A drive letter, a colon and one or more separators of either kind, then a path character. The
// letter must not follow a letter, digit or backslash, which excludes `https://` and regex
// escapes such as `[^\s:/]`.
const drivePath = /(?<![A-Za-z0-9\\])[A-Za-z]:[\\/]+[A-Za-z0-9._-]/;
// A home folder on Linux or macOS: home or Users at the root, then a user name.
const homePath = /(?<![A-Za-z0-9])\/(?:home|Users)\/[^/\s'"`]+/;
// A Windows profile folder: a backslash, Users, a backslash and a user name; also escaped.
const windowsProfilePath = /\\{1,2}Users\\{1,2}[^\\\s'"`]+/i;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches `word` on its own, ignoring case, so a host name inside a longer word does not count. */
function wholeWord(word: string): RegExp | undefined {
  return word === ''
    ? undefined
    : new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(word)}(?![A-Za-z0-9])`, 'i');
}

/**
 * Finds lines that hold the machine's host name, the OS username or a local absolute path.
 * Leave out an identity part to skip it.
 */
export function findPrivateDetails(
  text: string,
  identity: Partial<LocalIdentity>,
): readonly PrivateDetail[] {
  const checks: readonly (readonly [PrivateDetailKind, RegExp | undefined])[] = [
    ['hostname', identity.hostname === undefined ? undefined : wholeWord(identity.hostname)],
    ['username', identity.username === undefined ? undefined : wholeWord(identity.username)],
    ['absolute-path', drivePath],
    ['absolute-path', homePath],
    ['absolute-path', windowsProfilePath],
  ];
  const details: PrivateDetail[] = [];
  text.split('\n').forEach((content, index) => {
    const kinds = new Set<PrivateDetailKind>();
    for (const [kind, pattern] of checks) {
      if (pattern?.test(content) === true) {
        kinds.add(kind);
      }
    }
    for (const kind of kinds) {
      details.push({ line: index + 1, kind });
    }
  });
  return details;
}
