import type { ReviewDiff, ReviewDiffFile } from '../api.ts';
import { hasHiddenCharacters, patchLines, shortCommit, visibleText } from '../review.ts';
import './DiffView.css';

/** How a file changed, in words beside its counts, so colour is never the only signal. */
function counts(file: ReviewDiffFile): string {
  if (file.added === null || file.removed === null) {
    return 'binary';
  }
  return `+${String(file.added)} −${String(file.removed)}`;
}

function FileName({ file }: { readonly file: ReviewDiffFile }) {
  const path = visibleText(file.path);
  if (file.previous_path === null) {
    return <span className="diff-file-name mono">{path}</span>;
  }
  return (
    <span className="diff-file-name mono">
      {visibleText(file.previous_path)} <span aria-label="renamed to">→</span> {path}
    </span>
  );
}

/**
 * One file's change. Every line is a React text node: the diff is untrusted text, so nothing in it
 * is ever parsed as markup, and hidden characters are shown by name.
 */
function DiffFile({ file }: { readonly file: ReviewDiffFile }) {
  const warns =
    hasHiddenCharacters(file.path) ||
    (file.previous_path !== null && hasHiddenCharacters(file.previous_path)) ||
    (file.patch !== null && hasHiddenCharacters(file.patch));
  return (
    <li className="diff-file">
      <details open>
        <summary className="diff-file-summary">
          <FileName file={file} />
          <span className="diff-file-counts mono">{counts(file)}</span>
        </summary>
        {warns ? (
          <p className="diff-warning">
            Holds invisible or direction-changing characters, shown here as ⟨U+…⟩.
          </p>
        ) : null}
        {file.patch === null ? (
          <p className="diff-none">The change is too large to show line by line.</p>
        ) : (
          <pre
            className="diff-patch mono"
            tabIndex={0}
            aria-label={`Changes to ${visibleText(file.path)}`}
          >
            {patchLines(file.patch).map((line, index) => (
              // Lines have no identity of their own; their order never changes.
              <span key={index} className={`diff-line diff-line-${line.kind}`}>
                {line.text}
                {'\n'}
              </span>
            ))}
          </pre>
        )}
      </details>
    </li>
  );
}

/** What a review's commit changed since its base, file by file. */
export function DiffView({ diff }: { readonly diff: ReviewDiff }) {
  return (
    <div className="diff">
      <p className="diff-commits">
        Changes from <span className="mono">{shortCommit(diff.base_commit)}</span> to{' '}
        <span className="mono">{shortCommit(diff.commit)}</span>
      </p>
      {diff.complete ? null : (
        <p className="diff-warning">
          This change is larger than the board shows, so only its files are listed.
        </p>
      )}
      {diff.files.length === 0 ? (
        <p className="diff-none">The commit changes no files.</p>
      ) : (
        <ul className="diff-files">
          {diff.files.map((file) => (
            <DiffFile key={`${file.previous_path ?? ''}\0${file.path}`} file={file} />
          ))}
        </ul>
      )}
    </div>
  );
}
