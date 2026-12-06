import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findPrivateDetails, type LocalIdentity } from './check.ts';

const rootDir = fileURLToPath(new URL('../..', import.meta.url));

/** Files that would be committed: tracked ones, plus new ones that are not ignored. */
function committableFiles(): readonly string[] {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: 30_000,
  })
    .split('\0')
    .filter((path) => path !== '');
}

/**
 * On CI the machine's names belong to a throwaway runner, not to a person, and its username
 * (`runner`) is also one of crewboard's own words. Paths are still checked everywhere.
 */
function identityToCheck(): Partial<LocalIdentity> {
  return process.env['CI'] === 'true'
    ? {}
    : { hostname: hostname(), username: userInfo().username };
}

describe('committed files', () => {
  it('hold no host name, OS username or local absolute path', () => {
    const identity = identityToCheck();
    const findings: string[] = [];
    for (const path of committableFiles()) {
      let content: string;
      try {
        content = readFileSync(join(rootDir, path), 'utf8');
      } catch {
        // Deleted in the working tree but still tracked: nothing to commit.
        continue;
      }
      if (content.includes('\0')) {
        continue;
      }
      for (const detail of findPrivateDetails(content, identity)) {
        // Only the location is reported, so a failure never prints the detail itself.
        findings.push(`${path}:${String(detail.line)}: ${detail.kind}`);
      }
    }
    expect(findings).toEqual([]);
  });
});
