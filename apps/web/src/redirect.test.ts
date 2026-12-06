import { describe, expect, it } from 'vitest';
import { destinationOf, safeRedirectPath } from './redirect.ts';

const origin = 'http://localhost:4173';

describe('safeRedirectPath', () => {
  it('keeps a path on this site', () => {
    expect(safeRedirectPath('/agents', origin)).toBe('/agents');
  });

  it('keeps the query and fragment of a path on this site', () => {
    expect(safeRedirectPath('/board?view=list#top', origin)).toBe('/board?view=list#top');
  });

  it.each([
    ['a protocol-relative URL', '//evil.example'],
    ['a protocol-relative URL with a path', '//evil.example/board'],
    ['a slash and a backslash', '/\\evil.example'],
    ['a backslash later in the path', '/board\\..\\evil.example'],
    ['an absolute URL', 'https://evil.example'],
    ['a script URL', 'javascript:alert(1)'],
    ['encoded slashes', '%2F%2Fevil.example'],
    ['a slash then encoded slashes', '/%2F%2Fevil.example'],
    ['a slash then an encoded backslash', '/%5Cevil.example'],
    ['a tab that URL parsing would strip', '/\t/evil.example'],
    ['a newline that URL parsing would strip', '/\n/evil.example'],
    ['malformed percent-encoding', '/%E0%A4%A'],
    ['a relative path', 'board'],
    ['an empty value', ''],
    ['a value that is not text', 42],
  ])('drops %s', (_case, value) => {
    expect(safeRedirectPath(value, origin)).toBeUndefined();
  });
});

describe('destinationOf', () => {
  it('goes to a safe path', () => {
    expect(destinationOf('/agents', origin)).toBe('/agents');
  });

  it('goes to the board instead of an unsafe or missing destination', () => {
    expect(destinationOf('//evil.example', origin)).toBe('/board');
    expect(destinationOf(undefined, origin)).toBe('/board');
  });
});
