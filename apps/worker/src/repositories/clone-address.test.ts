import { isPublicAddress } from '@crewboard/domain';
import { describe, expect, it } from 'vitest';
import { findAddress, internet, type CloneNetwork } from './clone-address.ts';

const signal = () => AbortSignal.timeout(10_000);
const host = 'git.example.com';
/** The production rules, with an answer of the test's own to every lookup. */
const resolvingTo = (...addresses: readonly string[]): CloneNetwork => ({
  ...internet,
  lookup: () => Promise.resolve(addresses),
});

describe('internet', () => {
  it('is all that production uses: public addresses, port 443, the system’s certificates', () => {
    expect(internet).toEqual({
      lookup: internet.lookup,
      isAllowedAddress: isPublicAddress,
      port: 443,
    });
  });
});

describe('findAddress', () => {
  it.each([
    ['this machine', ['127.0.0.1']],
    ['this machine over IPv6', ['::1']],
    ['this machine, as IPv4 inside IPv6', ['::ffff:127.0.0.1']],
    ['this machine behind NAT64', ['64:ff9b::7f00:1']],
    ['a private network', ['10.0.0.1']],
    ['a cloud’s metadata service', ['169.254.169.254']],
    ['a public address, and then a private one', ['8.8.8.8', '192.168.0.1']],
    ['public addresses with one other among them', ['8.8.8.8', 'fd00::1', '2606:4700::1111']],
  ])('refuses a name that leads to %s', async (_name, addresses) => {
    expect(await findAddress(resolvingTo(...addresses), host, signal())).toEqual({
      ok: false,
      error: 'address_not_allowed',
    });
  });

  it('says so when the name has no address, or cannot be looked up', async () => {
    const notFound = { ok: false, error: 'host_not_found' };
    expect(await findAddress(resolvingTo(), host, signal())).toEqual(notFound);
    const failing = { ...internet, lookup: () => Promise.reject(new Error('ENOTFOUND')) };
    expect(await findAddress(failing, host, signal())).toEqual(notFound);
  });

  it('stops waiting for a lookup when its caller stops', async () => {
    const caller = new AbortController();
    const waiting = { ...internet, lookup: () => new Promise<never>(() => undefined) };
    const found = findAddress(waiting, host, caller.signal);
    caller.abort(new Error('Example: enough of this.'));
    await expect(found).rejects.toThrow('enough of this');
  });
});
