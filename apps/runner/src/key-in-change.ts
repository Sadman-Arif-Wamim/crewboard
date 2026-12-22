// Looks for an engine's own keys in what a run would push (ADR 0046). An agent can write its key
// into a file, such as an example configuration, and a pushed branch stays in the repository's
// history for good. It looks only at what the run's commits add, file names included, so a project
// that already holds such a text can still be worked on. The keys are the values the engine was
// given, in the forms redact.ts knows; patterns are left out, because a project may well hold
// made-up keys in its tests.
import type { CommitId } from '@crewboard/domain';
import { GitOutputTooLarge, type Git } from '@crewboard/git';
import type { EngineKey } from './engines.ts';
import { formsOf } from './redact.ts';
import type { RunCheckout } from './run-work.ts';

/** The most added and removed text that is read. A larger change is refused, since it is unread. */
const maxPatchBytes = 128 * 1024 * 1024;

export type KeySearch =
  | { readonly kind: 'none' }
  /** `path` is the file's name, which may hold the key itself: redact it. */
  | { readonly kind: 'found'; readonly path: string; readonly variable: string }
  | { readonly kind: 'too-large' };

export interface AddedText {
  readonly path: string;
  readonly text: string;
}

/**
 * What each hunk of a patch adds, line breaks included, so a key of several lines is found whole.
 * The patch has no prefixes on its paths and no context lines. A hunk's header says how many lines
 * follow, so an added line that looks like a header is not taken for one.
 */
export function* addedTexts(patch: string): Generator<AddedText> {
  let at = 0;
  let path = '';
  const nextLine = () => {
    const end = patch.indexOf('\n', at);
    const line = patch.slice(at, end === -1 ? patch.length : end);
    at = end === -1 ? patch.length : end + 1;
    return line;
  };
  while (at < patch.length) {
    const line = nextLine();
    if (line.startsWith('+++ ')) {
      // git ends a name that holds a space with a tab.
      path = line.slice(4).replace(/\t$/, '');
      continue;
    }
    const counts = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (counts === null) {
      continue;
    }
    let left = Number(counts[1] ?? 1) + Number(counts[2] ?? 1);
    const added: string[] = [];
    while (left > 0 && at < patch.length) {
      const changed = nextLine();
      // `\ No newline at end of file` is a note, not a line.
      if (!changed.startsWith('\\')) {
        left -= 1;
      }
      if (changed.startsWith('+')) {
        added.push(changed.slice(1));
      }
    }
    if (added.length > 0) {
      yield { path, text: added.join('\n') };
    }
  }
}

/** Looks for `keys` in what the commits after the job's base, up to `commit`, add. */
export async function findKeyInChange(
  git: Git,
  checkout: Pick<RunCheckout, 'gitDir' | 'baseCommit'>,
  commit: CommitId,
  keys: readonly EngineKey[],
  signal: AbortSignal,
): Promise<KeySearch> {
  const wanted = keys.map(({ variable, value }) => ({ variable, forms: formsOf(value) }));
  if (wanted.every(({ forms }) => forms.length === 0)) {
    return { kind: 'none' };
  }
  const variableIn = (text: string) =>
    wanted.find(({ forms }) => forms.some((form) => text.includes(form)))?.variable;
  // Every commit, and a merge against each parent: all of them are pushed.
  const log = (...args: readonly string[]) =>
    git.run(
      ['log', '--format=', '-m', '--no-renames', ...args, `${checkout.baseCommit}..${commit}`],
      { signal, env: { GIT_DIR: checkout.gitDir }, maxOutputBytes: maxPatchBytes },
    );
  try {
    const names = await log('--name-only', '--diff-filter=A', '-z');
    for (const name of names.split('\0')) {
      const variable = variableIn(name);
      if (variable !== undefined) {
        return { kind: 'found', path: name.trim(), variable };
      }
    }
    const patch = await log(
      ...['--patch', '--unified=0', '--no-prefix', '--no-color', '--no-ext-diff', '--no-textconv'],
      // Binary files too, and those a .gitattributes file calls binary.
      '--text',
    );
    for (const { path, text } of addedTexts(patch)) {
      // Without its zero bytes, UTF-16 reads as the plain text it stands for.
      const variable = variableIn(text) ?? variableIn(text.replaceAll('\0', ''));
      if (variable !== undefined) {
        return { kind: 'found', path, variable };
      }
    }
  } catch (error) {
    if (error instanceof GitOutputTooLarge) {
      return { kind: 'too-large' };
    }
    throw error;
  }
  return { kind: 'none' };
}
