// Runners commit on people's own computers, so nothing of the computer's git configuration may
// shape a commit: not its system or global files, not the environment, not a repository's own
// settings. Each test plants configuration that would change the commit or run a program, then
// checks that crewboard's commit is untouched and nothing ran.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGit, gitIdentity, type Git } from './git.ts';

const signal = AbortSignal.timeout(60_000);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-git-isolation-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A path git reads the same on every platform. */
function forGit(path: string): string {
  return path.replaceAll('\\', '/');
}

/** Configuration that signs every commit, names someone else, and runs programs. */
function hostileConfig(markerDir: string, hooksDir: string): string {
  const marker = forGit(join(markerDir, 'ran'));
  return [
    '[user]',
    '\tname = Someone Else',
    '\temail = someone@example.com',
    '[commit]',
    '\tgpgSign = true',
    '[tag]',
    '\tgpgSign = true',
    '[gpg]',
    `\tprogram = ${forGit(join(markerDir, 'no-such-gpg'))}`,
    '[core]',
    `\thooksPath = ${forGit(hooksDir)}`,
    `\tfsmonitor = echo ran > "${marker}"`,
    '',
  ].join('\n');
}

/** Plants hostile configuration everywhere git could look on the host, and returns its env. */
async function hostileHost(): Promise<{
  readonly env: Record<string, string | undefined>;
  readonly markerDir: string;
}> {
  const home = join(root, 'home');
  const markerDir = join(root, 'markers');
  const hooksDir = join(root, 'hooks');
  await Promise.all([
    mkdir(join(home, '.config', 'git'), { recursive: true }),
    mkdir(markerDir),
    mkdir(hooksDir),
  ]);
  const config = hostileConfig(markerDir, hooksDir);
  const hook = `#!/bin/sh\necho ran > "${forGit(join(markerDir, 'ran'))}"\n`;
  await Promise.all([
    writeFile(join(home, '.gitconfig'), config),
    writeFile(join(home, '.config', 'git', 'config'), config),
    writeFile(join(root, 'system-config'), config),
    ...['pre-commit', 'commit-msg', 'post-commit'].map((name) =>
      writeFile(join(hooksDir, name), hook, { mode: 0o755 }),
    ),
  ]);
  return {
    markerDir,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_SYSTEM: join(root, 'system-config'),
      GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'commit.gpgSign',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_PARAMETERS: "'user.name'='Someone Else'",
      GIT_AUTHOR_NAME: 'Someone Else',
      GIT_AUTHOR_EMAIL: 'someone@example.com',
      GIT_COMMITTER_NAME: 'Someone Else',
      GIT_COMMITTER_EMAIL: 'someone@example.com',
      EMAIL: 'someone@example.com',
    },
  };
}

/** A repository with one file to commit. */
async function aRepository(git: Git): Promise<string> {
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git.run(['init', '--quiet', '--initial-branch=main', repo], { signal });
  await writeFile(join(repo, 'example.txt'), 'example\n');
  return repo;
}

async function commitAndRead(git: Git, repo: string): Promise<string> {
  await git.run(['add', '--all'], { cwd: repo, signal });
  await git.run(['status', '--porcelain'], { cwd: repo, signal });
  await git.run(['commit', '--quiet', '--message', 'Example commit'], { cwd: repo, signal });
  return git.run(['cat-file', 'commit', 'HEAD'], { cwd: repo, signal });
}

describe('git on a host with its own configuration', () => {
  it('commits as crewboard, unsigned, and runs no hook or monitor of the host', async () => {
    const host = await hostileHost();
    const git = createGit({ timeoutMs: 30_000, host: host.env });
    const repo = await aRepository(git);

    const commit = await commitAndRead(git, repo);

    const identity = `${gitIdentity.name} <${gitIdentity.email}>`;
    expect(commit).toMatch(new RegExp(`^author ${identity} `, 'm'));
    expect(commit).toMatch(new RegExp(`^committer ${identity} `, 'm'));
    expect(commit).not.toContain('gpgsig');
    expect(commit).not.toContain('Someone Else');
    expect(existsSync(join(host.markerDir, 'ran'))).toBe(false);
  });

  it('ignores a repository’s own settings that would sign, run hooks or start a monitor', async () => {
    const host = await hostileHost();
    const git = createGit({ timeoutMs: 30_000, host: host.env });
    const repo = await aRepository(git);
    await writeFile(
      join(repo, '.git', 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${hostileConfig(host.markerDir, join(root, 'hooks'))}`,
    );

    const commit = await commitAndRead(git, repo);

    expect(commit).toMatch(/^author crewboard <crewboard@crewboard\.invalid> /m);
    expect(commit).not.toContain('gpgsig');
    expect(existsSync(join(host.markerDir, 'ran'))).toBe(false);
  });
});
