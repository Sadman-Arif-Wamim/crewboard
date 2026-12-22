// A runner's first start (ADR 0026): it asks to pair, logs the code for a member to type on the
// Agents page, and polls until the request is approved and its credential collected. A request
// that expires unapproved is replaced by a new one, with a new code.
import type { EngineName } from '@crewboard/domain';
import type { Random } from '@crewboard/kernel';
import type { PairingApi, RequestedPairing } from './api.ts';
import { backoffMs } from './claim-loop.ts';

export interface PairingLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
}

export interface PairingDeps {
  readonly api: PairingApi;
  readonly random: Random;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: PairingLog;
}

export type PairingEnd =
  | { readonly kind: 'paired'; readonly runnerId: string; readonly credential: string }
  | { readonly kind: 'unknown-organization' }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'stopped' };

const backoff = { initialMs: 1_000, maxMs: 60_000 };

/**
 * Pairs the runner as `name`, telling the server which engines it has. Ends early, `stopped`, once
 * `signal` aborts.
 */
export async function pairRunner(
  deps: PairingDeps,
  runner: { readonly name: string; readonly engines: readonly EngineName[] },
  signal: AbortSignal,
): Promise<PairingEnd> {
  const { name, engines } = runner;
  const { api, random, log } = deps;
  let failures = 0;
  // A function, not `signal.aborted` inline: it changes while the run awaits, which the type
  // checker cannot see.
  const isStopped = (): boolean => signal.aborted;
  /** Waits, unless stopped; answers whether to go on. */
  const wait = async (durationMs: number) => {
    try {
      await deps.sleep(durationMs, signal);
      return true;
    } catch {
      return false;
    }
  };
  /** Runs `call`, backing off after a failure; undefined once stopped. */
  const withRetries = async <T>(call: () => Promise<T>, what: string): Promise<T | undefined> => {
    while (!isStopped()) {
      try {
        const answer = await call();
        failures = 0;
        return answer;
      } catch (error) {
        if (isStopped()) {
          return undefined;
        }
        failures += 1;
        const delayMs = backoffMs(failures, random, backoff);
        log.warn({ err: error, failures, retry_in_ms: delayMs }, `could not ${what}; backing off`);
        if (!(await wait(delayMs))) {
          return undefined;
        }
      }
    }
    return undefined;
  };

  while (!isStopped()) {
    const requested = await withRetries(
      () => api.requestPairing(name, engines, signal),
      'ask to pair',
    );
    if (requested === undefined) {
      break;
    }
    if (requested.kind === 'unknown-organization') {
      return requested;
    }
    if (requested.kind === 'refused') {
      return { kind: 'refused', code: requested.code };
    }
    const pairing: RequestedPairing = requested.pairing;
    log.info(
      { runner_name: name, pairing_code: pairing.code, expires_at: pairing.expiresAt },
      'waiting for approval: on the Agents page, approve this runner by typing its pairing code',
    );
    for (;;) {
      if (!(await wait(pairing.pollIntervalMs))) {
        return { kind: 'stopped' };
      }
      const polled = await withRetries(
        () => api.pollPairing(pairing, signal),
        'check for approval',
      );
      if (polled === undefined) {
        return { kind: 'stopped' };
      }
      if (polled.kind === 'paired') {
        return polled;
      }
      if (polled.kind === 'gone') {
        log.warn({ code: polled.code }, 'the request to pair ended unapproved; asking again');
        break;
      }
    }
  }
  return { kind: 'stopped' };
}
