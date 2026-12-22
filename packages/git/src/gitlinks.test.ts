import { describe, expect, it } from 'vitest';
import { changedGitlinks } from './gitlinks.ts';

const [none, one, two] = ['0', '1', '2'].map((digit) => digit.repeat(40));
const entry = (from: string, to: string, status: string, path: string) =>
  `:${from} ${to} ${String(one)} ${String(two)} ${status}\0${path}\0`;

describe('changedGitlinks', () => {
  it('names added, moved and replaced-by gitlinks, with any character in their paths', () => {
    const raw = [
      entry('000000', '160000', 'A', 'new sub'),
      entry('160000', '160000', 'M', 'moved\nsub'),
      entry('100644', '160000', 'T', 'was-a-file'),
    ].join('');
    expect(changedGitlinks(raw)).toEqual(['new sub', 'moved\nsub', 'was-a-file']);
  });

  it('leaves files, and gitlinks that are removed, alone', () => {
    const raw = [
      entry('100644', '100755', 'M', '160000'),
      entry('160000', '000000', 'D', 'removed-sub'),
      `:000000 100644 ${String(none)} ${String(one)} A\0:000000 160000 x\0`,
    ].join('');
    expect(changedGitlinks(raw)).toEqual([]);
    expect(changedGitlinks('')).toEqual([]);
  });
});
