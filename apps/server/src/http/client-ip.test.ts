import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { createClientIpResolver, isAddressOrCidr } from './client-ip.ts';

function from(ip: string, forwardedFor?: string): FastifyRequest {
  const headers = forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor };
  // Only the address and the header are read.
  return { ip, headers } as unknown as FastifyRequest;
}

describe('createClientIpResolver', () => {
  const clientIpOf = createClientIpResolver(['10.0.0.0/8', '192.0.2.7', 'fd00::/8']);

  it.each([
    [
      'ignores a spoofed header from an untrusted peer',
      '203.0.113.9',
      '198.51.100.1',
      '203.0.113.9',
    ],
    ['reads the header from a trusted peer', '10.1.2.3', '198.51.100.1', '198.51.100.1'],
    ['skips trusted hops from the right', '192.0.2.7', '198.51.100.1, 10.9.9.9', '198.51.100.1'],
    [
      'ignores what the client put left of its address',
      '10.1.2.3',
      '1.1.1.1, 198.51.100.1',
      '198.51.100.1',
    ],
    ['matches an IPv4 peer written as IPv6', '::ffff:10.1.2.3', '198.51.100.1', '198.51.100.1'],
    ['reads IPv6 addresses', 'fd00::1', '2001:db8::5', '2001:db8::5'],
    ['keeps the peer when every hop is trusted', '10.1.2.3', '10.4.4.4', '10.1.2.3'],
    [
      'keeps the peer when the address is unreadable',
      '10.1.2.3',
      '198.51.100.1, unknown',
      '10.1.2.3',
    ],
  ])('%s', (_name, peer, forwardedFor, expected) => {
    expect(clientIpOf(from(peer, forwardedFor))).toBe(expected);
  });

  it('uses the direct address with no proxy listed', () => {
    expect(createClientIpResolver([])(from('10.1.2.3', '198.51.100.1'))).toBe('10.1.2.3');
  });
});

describe('isAddressOrCidr', () => {
  it('accepts addresses and ranges, and nothing else', () => {
    expect(['10.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8'].map(isAddressOrCidr)).toEqual(
      Array(4).fill(true),
    );
    expect(['', 'proxy', '10.0.0.0/33', '10.0.0.0/', '10.0.0.0/8/8'].map(isAddressOrCidr)).toEqual(
      Array(5).fill(false),
    );
  });
});
