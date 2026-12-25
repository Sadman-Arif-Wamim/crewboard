// Decides which address git may connect to for a host's name (ADR 0053). The name is looked up once,
// here, and git is then told the address, so a name that changes its answer after the check changes
// nothing. A name that also leads somewhere it should not is refused whole.
import { lookup } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import { isPublicAddress, type ImportFailureReason } from '@crewboard/domain';
import { err, ok, type Result } from '@crewboard/kernel';

/** How repositories are reached. Production uses `internet`; tests use servers of their own. */
export interface CloneNetwork {
  /** Every address of a host's name. */
  readonly lookup: (host: string) => Promise<readonly string[]>;
  readonly isAllowedAddress: (address: string) => boolean;
  readonly port: number;
  /** A certificate to trust instead of the system's. Certificates are checked in any case. */
  readonly certificateFile?: string;
}

export const internet: CloneNetwork = {
  lookup: async (host) =>
    (await lookup(host, { all: true, order: 'verbatim' })).map(({ address }) => address),
  isAllowedAddress: isPublicAddress,
  port: 443,
};

const lookupTimeoutMs = 10_000;
const connectTimeoutMs = 10_000;
/** A name can have any number of addresses; one that answers is among the first, or none is. */
const maxTriedAddresses = 4;

/** The lookup has no signal of its own, so it is left behind when time is up. */
async function lookUp(
  network: CloneNetwork,
  host: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(lookupTimeoutMs)]);
  stop.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const onAbort = () => {
    stopped.reject(stop.reason as Error);
  };
  stop.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([network.lookup(host), stopped.promise]);
  } finally {
    stop.removeEventListener('abort', onAbort);
  }
}

/** Whether something accepts a connection there. git itself would wait minutes to find out. */
function answers(address: string, port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port, signal });
    const end = (hasAnswered: boolean) => {
      socket.destroy();
      resolve(hasAnswered);
    };
    socket.setTimeout(connectTimeoutMs, () => {
      end(false);
    });
    socket.once('connect', () => {
      end(true);
    });
    socket.on('error', () => {
      end(false);
    });
  });
}

/**
 * The one address of `host` that git is to use: the first that answers, IPv4 before IPv6. Refused,
 * before anything is sent, if any address of the name is not allowed.
 */
export async function findAddress(
  network: CloneNetwork,
  host: string,
  signal: AbortSignal,
): Promise<Result<string, ImportFailureReason>> {
  let addresses: readonly string[];
  try {
    addresses = await lookUp(network, host, signal);
  } catch {
    signal.throwIfAborted();
    return err('host_not_found');
  }
  if (addresses.length === 0) {
    return err('host_not_found');
  }
  if (!addresses.every(network.isAllowedAddress)) {
    return err('address_not_allowed');
  }
  const inOrder = addresses.toSorted((left, right) => isIP(left) - isIP(right));
  for (const address of inOrder.slice(0, maxTriedAddresses)) {
    const hasAnswered = await answers(address, network.port, signal);
    signal.throwIfAborted();
    if (hasAnswered) {
      return ok(address);
    }
  }
  return err('host_unreachable');
}
