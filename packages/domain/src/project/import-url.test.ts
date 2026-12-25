import { describe, expect, it } from 'vitest';
import {
  importHostRefusal,
  maxRepositoryUrlLength,
  parseImportHosts,
  parseRepositoryUrl,
  repositoryUrlText,
} from './import-url.ts';

const parsedText = (input: string) => {
  const parsed = parseRepositoryUrl(input);
  return parsed.ok ? repositoryUrlText(parsed.value) : undefined;
};
const messageOf = (input: string) => {
  const parsed = parseRepositoryUrl(input);
  return parsed.ok ? undefined : parsed.error.message;
};

describe('parseRepositoryUrl', () => {
  it.each([
    ['https://git.example.com/team/project.git', 'https://git.example.com/team/project.git'],
    ['  https://git.example.com/project\n', 'https://git.example.com/project'],
    ['HTTPS://Git.Example.COM/Team/Project', 'https://git.example.com/Team/Project'],
    ['https://git.example.com:443/project', 'https://git.example.com/project'],
    ['https://git.example.com/~me/a_b+c@d=e,f:g/', 'https://git.example.com/~me/a_b+c@d=e,f:g/'],
    ['https://git.example.com/caf%C3%A9.git', 'https://git.example.com/caf%C3%A9.git'],
    ['https://gitserver/project..x/.git', 'https://gitserver/project..x/.git'],
  ])('reads %j', (input, text) => {
    expect(parsedText(input)).toBe(text);
  });

  it.each([
    ['another protocol', 'http://git.example.com/project', /start with https/],
    ['a program', 'ext::sh -c example', /whole address/],
    ['SSH in short form', 'git@git.example.com:team/project.git', /whole address/],
    ['a path', '/srv/project.git', /whole address/],
    ['nothing', ' ', /whole address/],
    ['a username', 'https://me@git.example.com/project', /username and password/],
    ['a password', 'https://me:secret@git.example.com/project', /username and password/],
    ['an empty username', 'https://@git.example.com/project', /username and password/],
    ['a query', 'https://git.example.com/project?token=secret', /\? or #/],
    ['an empty query', 'https://git.example.com/project?', /\? or #/],
    ['a fragment', 'https://git.example.com/project#secret', /\? or #/],
    ['another port', 'https://git.example.com:8443/project', /port 443/],
    ['a port that only ends like it', 'https://git.example.com:1:443/project', /port 443/],
    ['an IPv4 address', 'https://127.0.0.1/project', /not an IP address/],
    ['a short IPv4 address', 'https://127.1/project', /not an IP address/],
    ['an IPv4 address as one number', 'https://2130706433/project', /not an IP address/],
    ['an IPv4 address in hexadecimal', 'https://0x7f000001/project', /not an IP address/],
    ['an IPv6 address', 'https://[::1]/project', /not an IP address/],
    ['no host', 'https:///project', /name a host/],
    ['a host that ends in a dot', 'https://git.example.com./project', /name a host/],
    ['a host with a backslash', 'https://git.example.com\\project/x', /name a host/],
    ['a host with an encoded letter', 'https://git%2eexample.com/project', /name a host/],
    ['no path', 'https://git.example.com', /repository’s path/],
    ['an empty path', 'https://git.example.com/', /repository’s path/],
    ['a path that goes up', 'https://git.example.com/a/../b', /repository’s path/],
    ['a path that ends by going up', 'https://git.example.com/a/..', /repository’s path/],
    ['an encoded line break', 'https://git.example.com/a%0ab', /repository’s path/],
    ['a space', 'https://git.example.com/a b', /repository’s path/],
    ['half an encoded character', 'https://git.example.com/a%2', /repository’s path/],
  ])('refuses %s, and does not repeat it', (_name, input, message) => {
    expect(messageOf(input)).toMatch(message);
    expect(messageOf(input)).not.toContain('secret');
  });

  it('refuses an address that is too long', () => {
    const start = 'https://git.example.com/';
    const longest = start + 'a'.repeat(maxRepositoryUrlLength - start.length);
    expect(parsedText(longest)).toBe(longest);
    expect(messageOf(`${longest}a`)).toMatch(/whole address/);
  });
});

describe('parseImportHosts', () => {
  it('reads names in any case, once each, and allows none', () => {
    expect(parseImportHosts('')).toEqual({ ok: true, value: [] });
    expect(parseImportHosts(' , ')).toEqual({ ok: true, value: [] });
    expect(parseImportHosts('Git.Example.com, code.example.org,git.example.com')).toEqual({
      ok: true,
      value: ['git.example.com', 'code.example.org'],
    });
  });

  it.each([
    ...['https://git.example.com', 'git.example.com:443', '*.example.com', '*'],
    ...['127.0.0.1', '[::1]', 'git.example.com/team', 'git.example.com code.example.org'],
    ...['.example.com', 'example.com.', '-a.example.com', `${'a'.repeat(64)}.example.com`],
    `${'a.'.repeat(127)}com`,
  ])('refuses %j', (list) => {
    expect(parseImportHosts(`git.example.com,${list}`)).toMatchObject({
      ok: false,
      error: { code: 'InvalidImportHosts' },
    });
  });
});

describe('importHostRefusal', () => {
  const url = { host: 'git.example.com', path: '/project' };

  it('allows only the exact names an operator listed', () => {
    expect(importHostRefusal([], url)).toBe('url_imports_off');
    expect(importHostRefusal(['example.com', 'a.git.example.com'], url)).toBe('host_not_allowed');
    expect(importHostRefusal(['code.example.org', 'git.example.com'], url)).toBeUndefined();
  });
});
