// Which address a request's rate limits are counted against (ADR 0041).
import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

export type ClientIpOf = (request: FastifyRequest) => string;

/** An IPv4 address written as IPv6, as a dual-stack socket reports it, in its IPv4 form. */
function plainAddress(address: string): string {
  return /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1] ?? address;
}

function familyOf(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === 6 ? 'ipv6' : 'ipv4';
}

/** An IP address, or a CIDR range such as 10.0.0.0/8. */
export function isAddressOrCidr(value: string): boolean {
  const [address = '', prefix, ...rest] = value.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) {
    return false;
  }
  return (
    prefix === undefined ||
    (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128))
  );
}

/**
 * Answers a request's client address. Anyone can send `X-Forwarded-For`, so it is read only when
 * the direct peer is one of `trustedProxies` (each accepted by `isAddressOrCidr`). Each proxy
 * appends the address it was reached from, so the client is the right-most address that is not
 * itself a trusted proxy; anything left of it is the sender's own claim.
 */
export function createClientIpResolver(trustedProxies: readonly string[]): ClientIpOf {
  const trusted = new BlockList();
  for (const entry of trustedProxies) {
    const [address = '', prefix] = entry.split('/');
    if (prefix === undefined) {
      trusted.addAddress(address, familyOf(address));
    } else {
      trusted.addSubnet(address, Number(prefix), familyOf(address));
    }
  }
  const isTrusted = (address: string): boolean => trusted.check(address, familyOf(address));
  return (request) => {
    const peer = plainAddress(request.ip);
    const header = request.headers['x-forwarded-for'];
    if (header === undefined || isIP(peer) === 0 || !isTrusted(peer)) {
      return peer;
    }
    const forwarded = (Array.isArray(header) ? header.join(',') : header)
      .split(',')
      .map((entry) => plainAddress(entry.trim()));
    const client = forwarded.findLast((address) => isIP(address) === 0 || !isTrusted(address));
    return client === undefined || isIP(client) === 0 ? peer : client;
  };
}
