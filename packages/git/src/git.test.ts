import { describe, expect, it } from 'vitest';
import { gitAllocationLimit, gitEnvironment, GitFailed, gitIdentity, gitNullPath } from './git.ts';

describe('gitEnvironment', () => {
  it('keeps only what starts git, and fixes everything that shapes what it writes', () => {
    expect(
      gitEnvironment({
        PATH: '/usr/bin',
        HOME: 'example-home',
        GIT_DIR: '/elsewhere',
        GIT_AUTHOR_NAME: 'Someone Else',
        EDITOR: 'example-editor',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitNullPath,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_ALLOC_LIMIT: gitAllocationLimit,
      GIT_AUTHOR_NAME: 'crewboard',
      GIT_AUTHOR_EMAIL: 'crewboard@crewboard.invalid',
      GIT_COMMITTER_NAME: 'crewboard',
      GIT_COMMITTER_EMAIL: 'crewboard@crewboard.invalid',
    });
  });

  it('keeps SystemRoot, which git needs to start on Windows', () => {
    expect(gitEnvironment({ SystemRoot: 'example-system-root' })).toMatchObject({
      SystemRoot: 'example-system-root',
    });
  });

  it('adds what one command needs, such as its index and dates', () => {
    expect(
      gitEnvironment({}, { GIT_INDEX_FILE: '/tmp/example/index', GIT_AUTHOR_DATE: '0 +0000' }),
    ).toMatchObject({ GIT_INDEX_FILE: '/tmp/example/index', GIT_AUTHOR_DATE: '0 +0000' });
  });

  it('commits under a domain that can never receive mail', () => {
    expect(gitIdentity.email.endsWith('.invalid')).toBe(true);
  });
});

describe('GitFailed', () => {
  it('keeps what git printed beside its error, which is where a conflict is reported', () => {
    expect(new GitFailed('merge-tree', 1, '', 'example output')).toMatchObject({
      ...{ command: 'merge-tree', exitCode: 1, stdout: 'example output' },
    });
    expect(new GitFailed('cat-file', 128, 'fatal: example').stdout).toBe('');
  });
});
