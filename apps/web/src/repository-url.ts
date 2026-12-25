// The server's rules for the address of a repository, repeated so most mistakes show before sending.
// Above all an address with a password in it, which then never leaves the page. The server still
// decides, and its answer is shown the same way.

const example = 'https://git.example.com/team/project.git';

/** Why an address cannot be imported from, in words; undefined when it can be sent. */
export function checkRepositoryUrl(
  text: string,
  allowedHosts: readonly string[],
): string | undefined {
  const address = text.trim();
  if (address === '') {
    return 'Enter the repository’s address.';
  }
  if (!/^https:\/\//i.test(address) || !URL.canParse(address)) {
    return `Enter the repository’s whole https address, such as ${example}.`;
  }
  const url = new URL(address);
  if (/^https:\/\/[^/?#]*@/i.test(address) || url.username !== '' || url.password !== '') {
    return 'Leave the username and password out of the address. Only public repositories can be imported.';
  }
  if (/[?#]/.test(address)) {
    return 'Leave out the part of the address that starts with ? or #.';
  }
  if (url.port !== '') {
    return 'Leave the port out of the address. Only port 443 is used.';
  }
  if (!allowedHosts.includes(url.hostname)) {
    return `This server imports only from ${hostList(allowedHosts)}.`;
  }
  return url.pathname === '/' ? 'Add the repository’s path to the address.' : undefined;
}

/** Hosts as people list them, such as "a.example.com or b.example.com". */
export function hostList(hosts: readonly string[]): string {
  return new Intl.ListFormat('en', { type: 'disjunction' }).format(hosts);
}
