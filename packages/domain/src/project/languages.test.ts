import { describe, expect, it } from 'vitest';
import { languageMeter, maxLanguages } from './languages.ts';

function sharesOf(files: Readonly<Record<string, number>>) {
  const meter = languageMeter();
  for (const [path, bytes] of Object.entries(files)) {
    meter.add(path, bytes);
  }
  return meter.shares();
}

describe('languageMeter', () => {
  it('weighs languages by the size of their files, the largest first', () => {
    expect(
      sharesOf({ 'a.sql': 100, 'src/a.ts': 400, 'src/web/B.TSX': 300, 'src/web/c.css': 200 }),
    ).toEqual([
      { name: 'TypeScript', percent: 70 },
      { name: 'CSS', percent: 20 },
      { name: 'SQL', percent: 10 },
    ]);
  });

  it.each([
    ...['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum', 'poetry.lock'],
    ...['data.json', 'README.md', 'config.yaml', 'LICENSE', '.gitignore', 'logo.svg'],
    ...['web/jquery.min.js', 'web/site.min.css', 'node_modules/x/index.js', 'a/vendor/b/c.go'],
    ...['third_party/z.c', 'dist/app.js', 'Pods/x/y.swift', '.yarn/releases/yarn.cjs'],
  ])('leaves out %s', (path) => {
    expect(sharesOf({ [path]: 1_000, 'main.go': 1 })).toEqual([{ name: 'Go', percent: 100 }]);
  });

  it('counts a file whose own name is that of a vendored folder', () => {
    expect(sharesOf({ 'src/vendor.py': 10 })).toEqual([{ name: 'Python', percent: 100 }]);
  });

  it('names no language for a project without code, or with empty files only', () => {
    expect(sharesOf({ 'README.md': 10 })).toEqual([]);
    expect(sharesOf({ 'a.ts': 0 })).toEqual([]);
  });

  it('leaves out what is under half a percent, and more than it may name', () => {
    expect(sharesOf({ 'a.ts': 1_000, 'a.py': 4 })).toEqual([{ name: 'TypeScript', percent: 100 }]);
    const ten = ['c', 'cs', 'dart', 'go', 'java', 'js', 'lua', 'php', 'py', 'rb'];
    const shares = sharesOf(Object.fromEntries(ten.map((extension) => [`a.${extension}`, 10])));
    expect(shares).toHaveLength(maxLanguages);
    // As large as each other, so by name.
    expect(shares.slice(0, 3).map(({ name }) => name)).toEqual(['C', 'C#', 'Dart']);
  });
});
