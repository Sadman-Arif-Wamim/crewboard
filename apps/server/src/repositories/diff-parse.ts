// Reads what `git diff` prints for a review (ADR 0036). Everything here is untrusted: file names
// and changed lines come from an agent's work. The parsers only split text; nothing is ever
// interpreted as markup, and the board shows it all as plain text.

/** One file's line counts, from `git diff --numstat -z`. */
export interface DiffFileStat {
  /** The file's path after the change. */
  readonly path: string;
  /** Its path before, when git found it renamed or copied; otherwise null. */
  readonly previousPath: string | null;
  /** Lines added and removed; null for a binary file, which has no lines. */
  readonly added: number | null;
  readonly removed: number | null;
}

/** A file's statistics and its part of the patch: git's text for it, from its `diff --git` on. */
export interface DiffFile extends DiffFileStat {
  readonly patch: string;
}

/** What `git diff` printed made no sense: never shown, so the request fails as a fault. */
export class UnreadableDiff extends Error {
  override readonly name = 'UnreadableDiff';
}

function count(text: string): number | null {
  if (text === '-') {
    return null;
  }
  if (!/^\d{1,10}$/.test(text)) {
    throw new UnreadableDiff('A file statistic is not a count.');
  }
  return Number(text);
}

/**
 * Splits `git diff --numstat -z` output. Each file is `added<TAB>removed<TAB>path<NUL>`, or, when
 * it was renamed, `added<TAB>removed<TAB><NUL>from<NUL>to<NUL>`. With `-z` paths are never quoted,
 * so any byte but NUL may be in one.
 */
export function parseNumstat(output: string): readonly DiffFileStat[] {
  const fields = output.split('\0');
  if (fields.at(-1) === '') {
    fields.pop();
  }
  const stats: DiffFileStat[] = [];
  for (let index = 0; index < fields.length;) {
    const field = fields[index] ?? '';
    const match = /^([^\t]*)\t([^\t]*)\t(.*)$/s.exec(field);
    if (match === null) {
      throw new UnreadableDiff('A file statistic has no counts.');
    }
    const [, added = '', removed = '', path = ''] = match;
    const counts = { added: count(added), removed: count(removed) };
    if (path !== '') {
      stats.push({ path, previousPath: null, ...counts });
      index += 1;
      continue;
    }
    const from = fields[index + 1];
    const to = fields[index + 2];
    if (from === undefined || to === undefined || from === '' || to === '') {
      throw new UnreadableDiff('A renamed file has no paths.');
    }
    stats.push({ path: to, previousPath: from, ...counts });
    index += 3;
  }
  return stats;
}

/**
 * Splits a patch into its files' parts, each from the line starting `diff --git ` to the next.
 * Only a line's start counts: a changed line always starts with a space, `+`, `-` or `\`, so no
 * file's content can start a part of its own.
 */
export function splitPatch(patch: string): readonly string[] {
  if (patch === '') {
    return [];
  }
  if (!patch.startsWith('diff --git ')) {
    throw new UnreadableDiff('The patch does not start with a file.');
  }
  // Only after a newline: a multiline `^` would also split after a carriage return or U+2028,
  // which a changed line may hold.
  return patch.split(/(?<=\n)(?=diff --git )/);
}

/**
 * Pairs each file's statistics with its part of the patch. Both come from the same commits with
 * the same rename detection, so git prints the files in the same order; any other count is a
 * fault.
 */
export function pairFiles(
  stats: readonly DiffFileStat[],
  parts: readonly string[],
): readonly DiffFile[] {
  if (stats.length !== parts.length) {
    throw new UnreadableDiff('The patch and its statistics list different files.');
  }
  return stats.map((stat, index) => ({ ...stat, patch: parts[index] ?? '' }));
}
