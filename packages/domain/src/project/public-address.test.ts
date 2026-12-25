import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isPublicAddress } from './public-address.ts';

/** Each reserved range, by its first and last address, with the public ones on either side. */
const reservedRanges = [
  ['0.0.0.0', '0.255.255.255', undefined, '1.0.0.0'],
  ['10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
  ['100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
  ['127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
  ['169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
  ['172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
  ['192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
  ['192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
  ['192.88.99.0', '192.88.99.255', '192.88.98.255', '192.88.100.0'],
  ['192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
  ['198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
  ['198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
  ['203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
  ['224.0.0.0', '255.255.255.255', '223.255.255.255', undefined],
  // 2000::/3 is the only public part of IPv6.
  ['::', '1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', undefined, '2000::'],
  ['4000::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '3fff:ffff::', undefined],
  ['2001::', '2001:1ff:ffff::', '2000:ffff::', '2001:200::'],
  ['2001:db8::', '2001:db8:ffff::', '2001:db7:ffff::', '2001:db9::'],
  ['2002::', '2002:ffff::', '2001:ffff::', '2003::'],
  ['3fff::', '3fff:fff:ffff::', '3ffe:ffff::', '3fff:1000::'],
] as const;

describe('isPublicAddress', () => {
  it.each(reservedRanges)(
    'refuses %s to %s, and nothing beside it',
    (first, last, before, after) => {
      expect([first, last].map(isPublicAddress)).toEqual([false, false]);
      for (const neighbour of [before, after]) {
        expect(neighbour === undefined || isPublicAddress(neighbour)).toBe(true);
      }
    },
  );

  it.each([
    ['this machine', '::1'],
    ['this machine, as IPv4 inside IPv6', '::ffff:127.0.0.1'],
    ['the same in hexadecimal', '::ffff:7f00:1'],
    ['the same with every group written', '0:0:0:0:0:ffff:7f00:1'],
    ['this machine behind NAT64', '64:ff9b::7f00:1'],
    ['a private network behind a local NAT64', '64:ff9b:1::a00:1'],
    ['this machine in the oldest IPv4 notation', '::127.0.0.1'],
    ['a private network through 6to4', '2002:a00:1::'],
    ['Teredo', '2001:0:7f00:1::'],
    ['a public IPv4 address inside IPv6', '::ffff:8.8.8.8'],
    ['a private network', 'fd00:ec2::254'],
    ['a link-local address', 'fe80::1'],
    ['a link-local address with its zone', 'fe80::1%eth0'],
    ['multicast', 'ff02::1'],
  ])('refuses %s', (_name, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '2606:4700::1111', '2A00:1450:4001:81B::200E', '2a00:1:2:3:4:5:6:7'])(
    'allows %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it.each([
    ...['', 'example.com', '8.8.8', '8.8.8.8.8', '8.8.8.256', '08.8.8.8', '0x8.8.8.8', '8.8.8.'],
    ...[' 8.8.8.8', '134744072', '2600', '2600:', '2600:1', ':2600::', '2600::1::2', '2600:::1'],
    ...['2600:1:2:3:4:5:6:7:8', '2600:1:2:3:4:5:6::7', '26000::', '2600::g', '[2600::1]'],
    ...['2600::8.8.8.8', '2600::1%eth0'],
  ])('refuses %j, which is no address', (text) => {
    expect(isPublicAddress(text)).toBe(false);
  });

  it('refuses every IPv4 address once it is wrapped in IPv6', () => {
    fc.assert(
      fc.property(fc.ipV4(), (address) => {
        const [a = 0, b = 0, c = 0, d = 0] = address.split('.').map(Number);
        const hex = `${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
        const wrapped = [`::ffff:${address}`, `::ffff:${hex}`, `64:ff9b::${hex}`, `2002:${hex}::`];
        expect(wrapped.filter(isPublicAddress)).toEqual([]);
      }),
    );
  });
});
