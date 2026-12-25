// Which addresses a repository may be cloned from (ADR 0053). A host's name can lead anywhere, such
// as the machine itself, the network behind it, or a cloud's metadata service. So only addresses of
// the public internet are allowed, and whatever does not parse as one is refused.

/** Every IPv4 block that is not public, by its first address and how many leading bits name it. */
const reservedIpv4Blocks = [
  ['0.0.0.0', 8], // This network
  ['10.0.0.0', 8], // Private
  ['100.64.0.0', 10], // Shared by a provider's customers
  ['127.0.0.0', 8], // The machine itself
  ['169.254.0.0', 16], // Link-local, where clouds keep their metadata services
  ['172.16.0.0', 12], // Private
  ['192.0.0.0', 24], // Protocol assignments
  ['192.0.2.0', 24], // Documentation
  ['192.88.99.0', 24], // Relays from IPv6 to IPv4
  ['192.168.0.0', 16], // Private
  ['198.18.0.0', 15], // Benchmarks
  ['198.51.100.0', 24], // Documentation
  ['203.0.113.0', 24], // Documentation
  ['224.0.0.0', 4], // Multicast
  ['240.0.0.0', 4], // Reserved, and broadcast
] as const;

/** An IPv4 address as a number. Undefined for any other text, and for a part with a leading zero. */
function ipv4Number(text: string): number | undefined {
  const parts = text.split('.');
  const isWhole = parts.length === 4 && parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part));
  const bytes = parts.map(Number);
  return isWhole && bytes.every((byte) => byte <= 255)
    ? bytes.reduce((total, byte) => total * 256 + byte, 0)
    : undefined;
}

function isPublicIpv4(address: number): boolean {
  return !reservedIpv4Blocks.some(([first, bits]) => {
    const size = 2 ** (32 - bits);
    const start = ipv4Number(first) ?? 0;
    return address >= start && address < start + size;
  });
}

/**
 * The eight groups of an IPv6 address. Undefined for any other text, for one with a zone, and for
 * one that ends in an IPv4 address in dots: the system writes only wrapped IPv4 addresses that way.
 */
function ipv6Groups(text: string): readonly number[] | undefined {
  const halves = text.split('::');
  const [left = [], right] = halves.map((half) => (half === '' ? [] : half.split(':')));
  const written = [...left, ...(right ?? [])];
  if (halves.length > 2 || !written.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) {
    return undefined;
  }
  // `::` stands for at least one group of zeros; without it all eight are written.
  const missing = 8 - written.length;
  if (right === undefined ? missing !== 0 : missing < 1) {
    return undefined;
  }
  const zeros = Array.from({ length: missing }, () => '0');
  return [...left, ...zeros, ...(right ?? [])].map((group) => Number.parseInt(group, 16));
}

/**
 * Only 2000::/3 is handed out for the public internet. That alone leaves out the machine itself,
 * private and link-local networks, multicast, and IPv4 addresses written as ::ffff:0:0/96 or
 * 64:ff9b::/96. What is reserved inside it is left out below.
 */
function isPublicIpv6(groups: readonly number[]): boolean {
  const [first = 0, second = 0] = groups;
  const isReserved =
    // 2001::/23, protocol assignments. Teredo is one: it wraps an IPv4 address.
    (first === 0x2001 && second < 0x0200) ||
    // 2001:db8::/32 and 3fff::/20, documentation.
    (first === 0x2001 && second === 0x0db8) ||
    (first === 0x3fff && second < 0x1000) ||
    // 2002::/16, 6to4, which wraps an IPv4 address.
    first === 0x2002;
  return first >= 0x2000 && first <= 0x3fff && !isReserved;
}

/** Whether an address, as the system's lookup writes it, belongs to the public internet. */
export function isPublicAddress(address: string): boolean {
  const ipv4 = ipv4Number(address);
  if (ipv4 !== undefined) {
    return isPublicIpv4(ipv4);
  }
  const groups = ipv6Groups(address);
  return groups !== undefined && isPublicIpv6(groups);
}
