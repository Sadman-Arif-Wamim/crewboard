import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pairFiles, parseNumstat, splitPatch, UnreadableDiff } from './diff-parse.ts';

describe('parseNumstat', () => {
  it('reads changed, binary and renamed files', () => {
    expect(
      parseNumstat('3\t1\tsrc/a.ts\0-\t-\tlogo.png\x000\t0\t\0old name.txt\0new\tname.txt\0'),
    ).toEqual([
      { path: 'src/a.ts', previousPath: null, added: 3, removed: 1 },
      { path: 'logo.png', previousPath: null, added: null, removed: null },
      { path: 'new\tname.txt', previousPath: 'old name.txt', added: 0, removed: 0 },
    ]);
  });

  it('reads nothing as no files', () => {
    expect(parseNumstat('')).toEqual([]);
  });

  it('refuses what is not a statistic', () => {
    expect(() => parseNumstat('x\t1\ta.ts\0')).toThrow(UnreadableDiff);
    expect(() => parseNumstat('a.ts\0')).toThrow(UnreadableDiff);
    expect(() => parseNumstat('1\t1\t\0only-from\0')).toThrow(UnreadableDiff);
  });

  it('keeps any path that has no NUL, exactly', () => {
    const path = fc.string({ minLength: 1 }).filter((text) => !text.includes('\0'));
    fc.assert(
      fc.property(fc.array(fc.tuple(path, fc.option(path), fc.nat())), (files) => {
        const output = files
          .map(([to, from, added]) =>
            from === null
              ? `${String(added)}\t0\t${to}\0`
              : `${String(added)}\t0\t\0${from}\0${to}\0`,
          )
          .join('');
        expect(parseNumstat(output)).toEqual(
          files.map(([to, from, added]) => ({ path: to, previousPath: from, added, removed: 0 })),
        );
      }),
    );
  });
});

describe('splitPatch', () => {
  it('splits at each file, and only at a line that starts one', () => {
    const first =
      'diff --git a/a b/a\n@@ -1 +1 @@\n-x diff --git a/z b/z\n+diff --git a/y b/y\n' +
      '+a\rdiff --git a/r b/r\n+b\u2028diff --git a/u b/u\n';
    const second = 'diff --git a/b b/b\nnew mode 100755\n';
    expect(splitPatch(first + second)).toEqual([first, second]);
  });

  it('reads an empty patch as no files, and refuses one that starts elsewhere', () => {
    expect(splitPatch('')).toEqual([]);
    expect(() => splitPatch('<script>alert(1)</script>')).toThrow(UnreadableDiff);
  });

  it('keeps every byte of the patch, whatever the changed lines hold', () => {
    const line = fc
      .tuple(fc.constantFrom(' ', '+', '-'), fc.string({ unit: 'binary' }))
      .map(([sign, text]) => sign + text.replaceAll('\n', ''));
    const file = fc.array(line).map((lines) => `diff --git a/f b/f\n${lines.join('\n')}\n`);
    fc.assert(
      fc.property(fc.array(file, { minLength: 1 }), (files) => {
        expect(splitPatch(files.join(''))).toEqual(files);
      }),
    );
  });
});

describe('pairFiles', () => {
  const stat = { path: 'a', previousPath: null, added: 1, removed: 0 };

  it('gives each file its part of the patch', () => {
    expect(pairFiles([stat], ['diff --git a/a b/a\n'])).toEqual([
      { ...stat, patch: 'diff --git a/a b/a\n' },
    ]);
  });

  it('refuses statistics and a patch that list different files', () => {
    expect(() => pairFiles([stat], [])).toThrow(UnreadableDiff);
  });
});
