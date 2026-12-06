import { describe, expect, it } from 'vitest';
import { safeRedirectPath } from './redirect.ts';

describe('safeRedirectPath', () => {
  it('keeps a path on this site, with its query and fragment', () => {
    expect(safeRedirectPath('/agents')).toBe('/agents');
    expect(safeRedirectPath('/board?view=list#top')).toBe('/board?view=list#top');
  });

  it.each([
    ['an absolute URL', 'https://other.example/board'],
    ['a protocol-relative URL', '//other.example/board'],
    ['a backslash trick', '/\\other.example'],
    ['a relative path', 'board'],
    ['a script URL', 'javascript:alert(1)'],
    ['an empty value', ''],
    ['a value that is not text', 42],
  ])('drops %s', (_case, value) => {
    expect(safeRedirectPath(value)).toBeUndefined();
  });
});
