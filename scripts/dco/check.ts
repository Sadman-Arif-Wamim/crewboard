/** One commit as `git log` reports it. */
export interface Commit {
  readonly sha: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly message: string;
}

/** A commit that fails the Developer Certificate of Origin check. */
export interface Violation {
  readonly sha: string;
  readonly subject: string;
  readonly message: string;
}

const fieldSeparator = '\x1f';
const recordSeparator = '\x1e';

/** The `git log --format` that `parseGitLog` reads: sha, author name, author email, raw message. */
export const gitLogFormat = `%H%x1f%an%x1f%ae%x1f%B%x1e`;

/** Parses the output of `git log --format=<gitLogFormat>`. */
export function parseGitLog(output: string): readonly Commit[] {
  return output
    .split(recordSeparator)
    .map((record) => record.replace(/^\s+/, ''))
    .filter((record) => record !== '')
    .map((record) => {
      const [sha = '', authorName = '', authorEmail = '', message = ''] =
        record.split(fieldSeparator);
      return { sha, authorName, authorEmail, message };
    });
}

const signOffPattern = /^Signed-off-by: .+ <([^<>\s]+)>[ \t]*$/gm;

/**
 * Dependabot's commits cannot carry a sign-off. Its author email is
 * `<numeric account ID>+dependabot[bot]@users.noreply.github.com`; the ID is not hard-coded.
 */
const dependabotEmailPattern = /^\d+\+dependabot\[bot\]@users\.noreply\.github\.com$/;

function isDependabot(commit: Commit): boolean {
  return commit.authorName === 'dependabot[bot]' && dependabotEmailPattern.test(commit.authorEmail);
}

function signOffEmails(message: string): readonly string[] {
  return [...message.matchAll(signOffPattern)].map((match) => match[1] ?? '');
}

/**
 * Finds commits that are not signed off by their author: each needs a `Signed-off-by:` line whose
 * email matches the author's, ignoring case, as the DCO GitHub App requires. Dependabot's commits
 * are exempt.
 */
export function findUnsignedCommits(commits: readonly Commit[]): readonly Violation[] {
  return commits.flatMap((commit) => {
    if (isDependabot(commit)) {
      return [];
    }
    const subject = commit.message.split('\n', 1)[0] ?? '';
    const emails = signOffEmails(commit.message);
    if (emails.length === 0) {
      return [{ sha: commit.sha, subject, message: 'has no Signed-off-by line' }];
    }
    const authorEmail = commit.authorEmail.toLowerCase();
    if (!emails.some((email) => email.toLowerCase() === authorEmail)) {
      return [
        {
          sha: commit.sha,
          subject,
          message: `is not signed off by its author <${commit.authorEmail}>`,
        },
      ];
    }
    return [];
  });
}
