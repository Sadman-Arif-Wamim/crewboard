import { describe, expect, it } from 'vitest';
import { findUnsignedCommits, parseGitLog, type Commit } from './check.ts';

const ada = { authorName: 'Ada Example', authorEmail: 'ada@example.com' };

function aCommit(overrides: Partial<Commit> = {}): Commit {
  return {
    sha: 'a'.repeat(40),
    ...ada,
    message: 'feat(domain): add tickets\n\nSigned-off-by: Ada Example <ada@example.com>\n',
    ...overrides,
  };
}

describe('parseGitLog', () => {
  it('returns no commits for empty output', () => {
    expect(parseGitLog('')).toEqual([]);
  });

  it('reads each record, keeping multi-line messages whole', () => {
    const output =
      `${'a'.repeat(40)}\x1fAda Example\x1fada@example.com\x1ffix: one\n\nBody line\n\x1e\n` +
      `${'b'.repeat(40)}\x1fBo Example\x1fbo@example.com\x1fci: two\n\x1e\n`;
    expect(parseGitLog(output)).toEqual([
      {
        sha: 'a'.repeat(40),
        authorName: 'Ada Example',
        authorEmail: 'ada@example.com',
        message: 'fix: one\n\nBody line\n',
      },
      {
        sha: 'b'.repeat(40),
        authorName: 'Bo Example',
        authorEmail: 'bo@example.com',
        message: 'ci: two\n',
      },
    ]);
  });
});

describe('findUnsignedCommits', () => {
  it('accepts a commit signed off by its author', () => {
    expect(findUnsignedCommits([aCommit()])).toEqual([]);
  });

  it('accepts a sign-off whose email differs from the author only in case', () => {
    const message = 'fix: one\n\nSigned-off-by: Ada Example <Ada@Example.com>\n';
    expect(findUnsignedCommits([aCommit({ message })])).toEqual([]);
  });

  it('accepts a commit with several sign-offs when one is the author', () => {
    const message =
      'fix: one\n\nSigned-off-by: Bo Example <bo@example.com>\nSigned-off-by: Ada Example <ada@example.com>\n';
    expect(findUnsignedCommits([aCommit({ message })])).toEqual([]);
  });

  it('rejects a commit with no sign-off', () => {
    expect(findUnsignedCommits([aCommit({ message: 'fix: one\n\nNo trailer here.\n' })])).toEqual([
      { sha: 'a'.repeat(40), subject: 'fix: one', message: 'has no Signed-off-by line' },
    ]);
  });

  it('rejects a commit signed off by someone other than its author', () => {
    const message = 'fix: one\n\nSigned-off-by: Bo Example <bo@example.com>\n';
    expect(findUnsignedCommits([aCommit({ message })])).toEqual([
      {
        sha: 'a'.repeat(40),
        subject: 'fix: one',
        message: 'is not signed off by its author <ada@example.com>',
      },
    ]);
  });

  it('ignores a sign-off that is not on a line of its own', () => {
    const message = 'fix: one\n\nSee Signed-off-by: Ada Example <ada@example.com>\n';
    expect(findUnsignedCommits([aCommit({ message })])).toHaveLength(1);
  });

  it('ignores a sign-off with no name', () => {
    const message = 'fix: one\n\nSigned-off-by: <ada@example.com>\n';
    expect(findUnsignedCommits([aCommit({ message })])).toHaveLength(1);
  });

  it('reports only the failing commits, in order', () => {
    const commits = [
      aCommit({ sha: '1'.repeat(40) }),
      aCommit({ sha: '2'.repeat(40), message: 'fix: two\n' }),
      aCommit({ sha: '3'.repeat(40), message: 'fix: three\n' }),
    ];
    expect(findUnsignedCommits(commits).map((violation) => violation.sha)).toEqual([
      '2'.repeat(40),
      '3'.repeat(40),
    ]);
  });

  it('skips commits authored by dependabot[bot]', () => {
    const commit = aCommit({
      authorName: 'dependabot[bot]',
      authorEmail: '12345+dependabot[bot]@users.noreply.github.com',
      message: 'build(deps): bump vitest from 5.1.2 to 5.1.3\n',
    });
    expect(findUnsignedCommits([commit])).toEqual([]);
  });

  it.each([
    ['the name without the email', 'dependabot[bot]', 'ada@example.com'],
    ['the email without the name', 'Ada Example', '12345+dependabot[bot]@users.noreply.github.com'],
    [
      'a look-alike email',
      'dependabot[bot]',
      '12345+dependabot[bot]@users.noreply.github.com.example.com',
    ],
    ['an email with no account ID', 'dependabot[bot]', 'dependabot[bot]@users.noreply.github.com'],
  ])('does not skip a commit with %s', (_case, authorName, authorEmail) => {
    const commit = aCommit({ authorName, authorEmail, message: 'build(deps): bump\n' });
    expect(findUnsignedCommits([commit])).toHaveLength(1);
  });
});
