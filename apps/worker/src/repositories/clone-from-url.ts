// Fetches a public repository from its https address (ADR 0053). The host is untrusted, and so is
// what its name leads to: the address is checked before anything is sent, git may use nothing but
// that address over https, and what arrives is measured while it arrives.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  importHostRefusal,
  repositoryUrlText,
  type ImportFailureReason,
  type RepositoryUrl,
} from '@crewboard/domain';
import { GitFailed, type Git } from '@crewboard/git';
import { findAddress, type CloneNetwork } from './clone-address.ts';
import { fetchOne, folderBytes, isCutOff, isDiskFull, Refused } from './import-fetch.ts';

export interface CloneDeps {
  /** From CREWBOARD_IMPORT_ALLOWED_HOSTS. The server checks it too, but only the worker connects. */
  readonly allowedHosts: readonly string[];
  readonly network: CloneNetwork;
}

/** An address that passed every check, and the one place git may connect to for it. */
export interface CheckedSource {
  readonly url: RepositoryUrl;
  readonly address: string;
}

/** Checks where the address leads. Throws `Refused`, before the host is sent anything. */
export async function checkSource(
  { allowedHosts, network }: CloneDeps,
  url: RepositoryUrl,
  signal: AbortSignal,
): Promise<CheckedSource> {
  const refusal = importHostRefusal(allowedHosts, url);
  if (refusal !== undefined) {
    throw new Refused(refusal);
  }
  const address = await findAddress(network, url.host, signal);
  if (!address.ok) {
    throw new Refused(address.error);
  }
  return { url, address: address.value };
}

/** git without the setting that pins an address ignores it, and would look the name up again. */
const firstGitThatPins = [2, 37] as const;

/** Whether git, by what `git --version` printed, can be held to one address. */
export function canPinAddress(gitVersion: string): boolean {
  const [, major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(gitVersion) ?? []).map(Number);
  const [firstMajor, firstMinor] = firstGitThatPins;
  return major > firstMajor || (major === firstMajor && minor >= firstMinor);
}

/** The `-c` settings that hold git to the checked address, and to checking its certificate. */
export function cloneSettings(
  { url, address }: CheckedSource,
  { port, certificateFile }: Pick<CloneNetwork, 'port' | 'certificateFile'>,
): readonly string[] {
  const pinned = address.includes(':') ? `[${address}]` : address;
  return [
    'protocol.allow=never',
    'protocol.https.allow=always',
    `http.curloptResolve=${url.host}:${String(port)}:${pinned}`,
    // Also makes git ignore the other addresses a plain file server can name for its objects.
    'http.followRedirects=false',
    'transfer.bundleURI=false',
    'fetch.uriProtocols=',
    'http.proxy=',
    'credential.helper=',
    'core.askPass=',
    'http.emptyAuth=false',
    ...(certificateFile === undefined ? [] : [`http.sslCAInfo=${certificateFile}`]),
    'http.sslVerify=true',
    // Under 1 KB/s for a minute is a host that has stopped.
    'http.lowSpeedLimit=1000',
    'http.lowSpeedTime=60',
  ].flatMap((setting) => ['-c', setting]);
}

/** What git says, in English as `LC_ALL` is set, and the reason it means. The first match counts. */
const reasonsByMessage: readonly (readonly [RegExp, ImportFailureReason])[] = [
  [/object format|mismatched algorithms/i, 'unsupported_object_format'],
  [/couldn't find remote ref/i, 'empty_repository'],
  [/returned error: 3\d\d/i, 'redirected'],
  [
    /could not read Username|Authentication failed|repository '.*' not found|returned error: 4\d\d/i,
    'repository_unavailable',
  ],
  [/unable to access|RPC failed|too slow|unexpected disconnect/i, 'host_unreachable'],
];

/** Why the clone failed. Never git's own message, which holds the address and reaches the logs. */
function refusedClone(error: unknown): unknown {
  if (!(error instanceof GitFailed)) {
    return error;
  }
  // The host's own words come after this prefix. They prove nothing, so no reason is read from them.
  const stderr = error.stderr.replace(/^remote: .*$/gm, '');
  if (isDiskFull(stderr)) {
    return new Error('git could not write the repository it was fetching: the disk is full.');
  }
  const known = reasonsByMessage.find(([message]) => message.test(stderr));
  return new Refused(known?.[1] ?? (isCutOff(stderr) ? 'shallow_history' : 'damaged'));
}

const measureEveryMs = 250;
const reportEveryMeasures = 8;
/** Even an empty file takes up a block, and a host can send any number of small ones. */
const blockBytes = 4_096;

/**
 * Runs `work` while measuring `folder`, and stops it once that holds more than `maxBytes`: git has
 * no such limit itself. `onBytes` hears the size every two seconds, and may throw to stop the work.
 */
async function withinSize(
  input: {
    readonly folder: string;
    readonly maxBytes: number;
    readonly onBytes: (bytes: number) => Promise<void>;
  },
  work: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const stop = new AbortController();
  const done = new AbortController();
  let reporting: Promise<void> | undefined;
  const report = (bytes: number) => {
    // Not awaited by the measuring, which a slow database must not hold up.
    reporting ??= input
      .onBytes(bytes)
      .catch((error: unknown) => {
        stop.abort(error);
      })
      .finally(() => {
        reporting = undefined;
      });
  };
  const measure = async () => {
    for (let count = 1; !done.signal.aborted; count += 1) {
      const bytes = await folderBytes(input.folder, blockBytes);
      if (bytes > input.maxBytes) {
        stop.abort(new Refused('too_large'));
        return;
      }
      if (count % reportEveryMeasures === 0) {
        report(bytes);
      }
      await sleep(measureEveryMs, undefined, { signal: done.signal }).catch(() => undefined);
    }
  };
  const measuring = measure().catch((error: unknown) => {
    // Without measuring there is no limit, so the work ends too.
    stop.abort(error);
  });
  try {
    await work(AbortSignal.any([signal, stop.signal]));
  } finally {
    done.abort();
    await measuring;
    await reporting;
  }
}

/** Fetches the branch the source's HEAD is on into `gitDir`, as `ref`, with its whole history. */
export function cloneInto(
  deps: { readonly git: Git; readonly network: CloneNetwork; readonly maxBytes: number },
  input: {
    readonly source: CheckedSource;
    readonly gitDir: string;
    readonly ref: string;
    /** Holds `gitDir`; also git's home folder, so it finds no `.netrc` and no key of the host's. */
    readonly scratch: string;
    readonly onBytes: (bytes: number) => Promise<void>;
  },
  signal: AbortSignal,
): Promise<void> {
  const { git, network, maxBytes } = deps;
  const { source, gitDir, ref, scratch, onBytes } = input;
  const { host, path } = source.url;
  const isUsualPort = network.port === 443;
  const fetch = {
    gitDir,
    source: isUsualPort
      ? repositoryUrlText(source.url)
      : `https://${host}:${String(network.port)}${path}`,
    refspec: `HEAD:${ref}`,
    settings: cloneSettings(source, network),
    env: { HOME: scratch },
    refusalOf: refusedClone,
  };
  return withinSize(
    { folder: scratch, maxBytes, onBytes },
    (stop) => fetchOne(git, fetch, stop),
    signal,
  );
}
