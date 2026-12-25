// The address of a repository to clone (ADR 0053). It is taken apart here once, by a pattern
// stricter than any URL parser, and put together again from its parts, so what was checked and what
// git gets cannot differ. No message repeats the address: it could hold a password.
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';

/** An https address on port 443, without a username, password, query or fragment. */
export interface RepositoryUrl {
  /** A host's name in lower case, never an IP address. */
  readonly host: string;
  /** Starts with a slash. */
  readonly path: string;
}

/** The text is not an address crewboard can clone from; the message says what to change. */
export type InvalidRepositoryUrl = DomainError<'InvalidRepositoryUrl'>;
/** An operator's list of hosts holds something that is not a host's name. */
export type InvalidImportHosts = DomainError<'InvalidImportHosts'>;

/** Where an import's repository comes from, and how many bytes of it there are. */
export type ImportedFrom =
  /** `bytes` is the size of the file that was uploaded. */
  | { readonly source: 'bundle'; readonly bytes: number }
  /** `bytes` is how much had arrived when the worker last said so. */
  | { readonly source: 'url'; readonly url: RepositoryUrl; readonly bytes: number };

export const maxRepositoryUrlLength = 2_000;

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const hostName = new RegExp(`^(?=.{1,253}$)${label}(?:\\.${label})*$`);
/** Programs read a name that ends in a number as an IPv4 address, such as 127.1 or 0x7f000001. */
const endsInNumber = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/;

function isHostName(text: string): boolean {
  return hostName.test(text) && !endsInNumber.test(text);
}

const urlParts = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)([?#])?/i;
/** Segments of plain characters and percent-encoded ones, of which none is a control character. */
const plainPath = /^(?:\/(?:[\w.~+@:=,-]|%[2-9a-f][0-9a-f])+)+\/?$/i;
const dotSegment = /\/\.{1,2}(?:\/|$)/;

/** Parses what a person typed. Spaces around it are ignored. */
export function parseRepositoryUrl(input: string): Result<RepositoryUrl, InvalidRepositoryUrl> {
  const refused = (message: string) => err({ code: 'InvalidRepositoryUrl' as const, message });
  const text = input.trim();
  const parts = text.length > maxRepositoryUrlLength ? null : urlParts.exec(text);
  if (parts === null) {
    return refused(
      'Enter the repository’s whole address, such as https://git.example.com/team/project.git.',
    );
  }
  const [, scheme = '', authority = '', path = '', rest] = parts;
  if (scheme.toLowerCase() !== 'https') {
    return refused('The address must start with https://.');
  }
  if (authority.includes('@')) {
    return refused(
      'Leave the username and password out of the address. Only public repositories can be imported.',
    );
  }
  if (rest !== undefined) {
    return refused('Leave out the part of the address that starts with ? or #.');
  }
  const host = authority.toLowerCase().replace(/:443$/, '');
  if (host.includes(':') && !host.startsWith('[')) {
    return refused('Leave the port out of the address. Only port 443 is used.');
  }
  if (!isHostName(host)) {
    return refused('The address must name a host, such as git.example.com, and not an IP address.');
  }
  if (!plainPath.test(path) || dotSegment.test(path)) {
    return refused('The address must have the repository’s path, without unusual characters.');
  }
  return ok({ host, path });
}

/** The address in the one form crewboard stores, shows and gives to git. */
export function repositoryUrlText(url: RepositoryUrl): string {
  return `https://${url.host}${url.path}`;
}

/** Parses an operator's list of host names, separated by commas. An empty one is allowed. */
export function parseImportHosts(list: string): Result<readonly string[], InvalidImportHosts> {
  const hosts = list
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== '');
  return hosts.every(isHostName)
    ? ok([...new Set(hosts)])
    : err({
        code: 'InvalidImportHosts',
        message:
          'Expected host names separated by commas, such as git.example.com, without https://, a port, a wildcard or an IP address.',
      });
}

/**
 * Why this server does not clone from the address, or undefined if it does. Only the hosts an
 * operator listed are allowed, each by its exact name; with none, importing from addresses is off.
 */
export function importHostRefusal(
  allowedHosts: readonly string[],
  url: RepositoryUrl,
): 'url_imports_off' | 'host_not_allowed' | undefined {
  if (allowedHosts.length === 0) {
    return 'url_imports_off';
  }
  return allowedHosts.includes(url.host) ? undefined : 'host_not_allowed';
}
