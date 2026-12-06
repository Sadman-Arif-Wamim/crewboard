import { describe, expect, it } from 'vitest';
import { findPrivateDetails } from './check.ts';

// Example paths are assembled from parts, so this file never holds one that the repository
// scan (committed-files.test.ts) would report.
const drive = 'C' + ':';
const slash = '/';
const backslash = '\\';
const identity = { hostname: 'example-host', username: 'example-user' };

describe('findPrivateDetails', () => {
  it('reports the host name and username as whole words, ignoring case', () => {
    expect(findPrivateDetails('built on EXAMPLE-HOST\nby example-user\n', identity)).toEqual([
      { line: 1, kind: 'hostname' },
      { line: 2, kind: 'username' },
    ]);
  });

  it('ignores the host name inside a longer word', () => {
    expect(findPrivateDetails('my-example-hostname', identity)).toEqual([]);
  });

  it('reports drive-letter paths with either separator, escaped or not', () => {
    const text = [
      `${drive}${backslash}work${backslash}file`,
      `${drive}${slash}work${slash}file`,
      `"${drive}${backslash}${backslash}work"`,
    ].join('\n');
    expect(findPrivateDetails(text, {}).map((detail) => detail.line)).toEqual([1, 2, 3]);
  });

  it('reports home folders on Linux, macOS and Windows', () => {
    const text = [
      `${slash}home${slash}someone${slash}x`,
      `${slash}Users${slash}someone${slash}x`,
      `${backslash}Users${backslash}someone`,
    ].join('\n');
    expect(findPrivateDetails(text, {})).toEqual([
      { line: 1, kind: 'absolute-path' },
      { line: 2, kind: 'absolute-path' },
      { line: 3, kind: 'absolute-path' },
    ]);
  });

  it('ignores URLs, relative paths and regex escapes', () => {
    const text = [
      'https://example.com/home/page',
      '../../node_modules/.cache/temporal',
      String.raw`/^[^\s:/]+:\d{1,5}$/`,
      'deploy/compose/README.md',
    ].join('\n');
    expect(findPrivateDetails(text, identity)).toEqual([]);
  });

  it('skips identity parts that are not given', () => {
    expect(findPrivateDetails('example-host', {})).toEqual([]);
  });
});
