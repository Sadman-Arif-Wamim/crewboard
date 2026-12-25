import { describe, expect, it } from 'vitest';
import { checkRepositoryUrl, hostList } from './repository-url.ts';

const hosts = ['git.example.com', 'code.example.org'];

describe('checkRepositoryUrl', () => {
  it('lets a public address on a listed host through, spaces around it or not', () => {
    for (const address of [
      'https://git.example.com/team/project.git',
      ' https://code.example.org/project ',
      'HTTPS://GIT.EXAMPLE.COM:443/project',
    ]) {
      expect(checkRepositoryUrl(address, hosts)).toBeUndefined();
    }
  });

  it.each([
    ['', 'Enter the repository’s address.'],
    ['git.example.com/project', 'whole https address'],
    ['http://git.example.com/project', 'whole https address'],
    ['git@git.example.com:team/project.git', 'whole https address'],
    ['https://', 'whole https address'],
    ['https://me@git.example.com/project', 'username and password'],
    ['https://me:example-secret@git.example.com/project', 'username and password'],
    ['https://@git.example.com/project', 'username and password'],
    ['https://git.example.com/project?token=example-secret', 'starts with ? or #'],
    ['https://git.example.com/project#', 'starts with ? or #'],
    ['https://git.example.com:8443/project', 'Only port 443'],
    ['https://example.com/project', 'only from git.example.com or code.example.org.'],
    ['https://git.example.com', 'path'],
  ])('refuses "%s", and never repeats what it says', (address, words) => {
    const problem = checkRepositoryUrl(address, hosts);
    expect(problem).toContain(words);
    expect(problem).not.toContain('example-secret');
  });
});

it('lists hosts as people do', () => {
  expect(hostList(['a.example.com'])).toBe('a.example.com');
  expect(hostList(hosts)).toBe('git.example.com or code.example.org');
});
