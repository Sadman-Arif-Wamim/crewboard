import { parseRepositoryUrl, repositoryUrlText } from '@crewboard/domain';
import { GitFailed, type Git } from '@crewboard/git';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { internet } from './clone-address.ts';
import { canPinAddress, cloneInto, cloneSettings } from './clone-from-url.ts';

const url = { host: 'git.example.com', path: '/team/project.git' };
const source = { url, address: '8.8.8.8' };

describe('cloneSettings', () => {
  it('holds git to one address over https, and to checking its certificate', () => {
    const settings = cloneSettings(source, internet).filter((text) => text !== '-c');
    expect(settings).toEqual([
      'protocol.allow=never',
      'protocol.https.allow=always',
      'http.curloptResolve=git.example.com:443:8.8.8.8',
      'http.followRedirects=false',
      'transfer.bundleURI=false',
      'fetch.uriProtocols=',
      'http.proxy=',
      'credential.helper=',
      'core.askPass=',
      'http.emptyAuth=false',
      'http.sslVerify=true',
      'http.lowSpeedLimit=1000',
      'http.lowSpeedTime=60',
    ]);
  });

  it('writes an IPv6 address in brackets, as its colons would be read as more fields', () => {
    expect(cloneSettings({ url, address: '2606:4700::1111' }, internet)).toContain(
      'http.curloptResolve=git.example.com:443:[2606:4700::1111]',
    );
  });
});

describe('canPinAddress', () => {
  it.each([
    ['git version 2.36.6', false],
    ['git version 2.37.0', true],
    ['git version 2.47.1.windows.1', true],
    ['git version 3.0.0', true],
    ['git version 1.99.0', false],
    ['something else', false],
  ])('judges %s', (version, expected) => {
    expect(canPinAddress(version)).toBe(expected);
  });
});

describe('cloneInto', () => {
  const failingWith = (stderr: string): Git => ({
    run: () => Promise.reject(new GitFailed('fetch', 128, stderr)),
  });
  const clone = (stderr: string) =>
    cloneInto(
      { git: failingWith(stderr), network: internet, maxBytes: 1_000_000 },
      {
        ...{ source, gitDir: 'example.git', ref: 'refs/heads/incoming' },
        ...{ scratch: import.meta.dirname, onBytes: () => Promise.resolve() },
      },
      AbortSignal.timeout(10_000),
    );

  it('never passes on git’s own words, which hold the address', async () => {
    const full = `fatal: ${repositoryUrlText(url)}: No space left on device`;
    // An error of the server's own, so it is tried again.
    await expect(clone(full)).rejects.toMatchObject({
      message: 'git could not write the repository it was fetching: the disk is full.',
    });
    await expect(
      clone(`fatal: unable to access '${repositoryUrlText(url)}'`),
    ).rejects.toMatchObject({ message: 'host_unreachable' });
  });

  it('reads no reason from what the host says', async () => {
    const said = 'remote: No space left on device\nfatal: unable to access the example\n';
    await expect(clone(said)).rejects.toMatchObject({ reason: 'host_unreachable' });
  });
});

describe('an address that was accepted', () => {
  it('means the same to the platform’s own parser', () => {
    const word = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
    const words = fc.array(word, { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(words, words, (labels, names) => {
        const [hostname, pathname] = [labels.join('.'), `/${names.join('/')}`];
        const text = `https://${hostname}${pathname}`;
        const parsed = parseRepositoryUrl(text);
        expect(parsed.ok ? repositoryUrlText(parsed.value) : undefined).toBe(text);
        expect(new URL(text)).toMatchObject({ hostname, pathname, port: '', search: '', hash: '' });
      }),
    );
  });

  it('has nothing in it that the platform’s parser takes for a username, query or fragment', () => {
    const noise = fc.stringMatching(/^[ab.:/@?#%2f\\[\]]*$/);
    fc.assert(
      fc.property(noise, (rest) => {
        const parsed = parseRepositoryUrl(`https://${rest}`);
        if (parsed.ok) {
          const text = repositoryUrlText(parsed.value);
          const { username, password, search, hash, href } = new URL(text);
          expect([username, password, search, hash]).toEqual(['', '', '', '']);
          expect(href.toLowerCase()).toBe(text.toLowerCase());
        }
      }),
      { numRuns: 2_000 },
    );
  });
});
