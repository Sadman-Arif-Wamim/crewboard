// How a run's setup went (ADR 0054): the command that makes a workspace ready, such as by installing
// the project's dependencies. It runs before the agent, and again before each run of the tests.
import { err, ok, type Result } from '@crewboard/kernel';
import { hasControlCharacters, isCount, type InvalidRunResult } from './result-checks.ts';

/** The most of a setup command's output a result keeps: its last part. */
export const maxSetupOutputTailLength = 16 * 1024;
/** The most addresses a result names that a failed setup tried to reach. */
export const maxRefusedAddresses = 10;
/** A host's longest name, a colon and a port. */
const maxAddressLength = 253 + 1 + 5;
const addressPattern = /^[a-z0-9.-]+:\d{1,5}$/;

export interface PassedSetup {
  readonly status: 'passed';
  readonly durationMs: number;
}

interface EndedSetup {
  readonly durationMs: number;
  readonly outputTail: string;
  /**
   * The addresses it tried to reach that its runner does not list, each `host:port` once, in the
   * order it tried them. Whoever wrote the code that ran chose them: untrusted.
   */
  readonly refusedAddresses: readonly string[];
}

export interface FailedSetup extends EndedSetup {
  readonly status: 'failed';
  /** Null when a signal ended the command, or it could not start. */
  readonly exitCode: number | null;
}

export interface TimedOutSetup extends EndedSetup {
  readonly status: 'timed_out';
}

/** The last setup a run made. */
export type SetupRun = PassedSetup | FailedSetup | TimedOutSetup;

/** Whether `address` is a host and a port as a result may name them. */
export function isRefusedAddress(address: string): boolean {
  return address.length <= maxAddressLength && addressPattern.test(address);
}

function invalid(message: string): Result<never, InvalidRunResult> {
  return err({ code: 'InvalidRunResult', message });
}

/** Checks a setup as it arrives from a runner. */
export function checkSetup(setup: SetupRun): Result<SetupRun, InvalidRunResult> {
  if (!isCount(setup.durationMs)) {
    return invalid('setup.duration_ms must be a whole number, 0 or more.');
  }
  if (setup.status === 'passed') {
    return ok(setup);
  }
  if (setup.outputTail.length > maxSetupOutputTailLength) {
    return invalid(
      `setup.output_tail must be at most ${String(maxSetupOutputTailLength)} characters.`,
    );
  }
  if (hasControlCharacters(setup.outputTail)) {
    return invalid('setup.output_tail must not hold control characters other than \\n and \\t.');
  }
  if (
    setup.status === 'failed' &&
    setup.exitCode !== null &&
    !Number.isSafeInteger(setup.exitCode)
  ) {
    return invalid('setup.exit_code must be a whole number or null.');
  }
  const addresses = setup.refusedAddresses;
  if (addresses.length > maxRefusedAddresses || new Set(addresses).size !== addresses.length) {
    return invalid(
      `setup.refused_addresses holds at most ${String(maxRefusedAddresses)} addresses, each once.`,
    );
  }
  return addresses.every(isRefusedAddress)
    ? ok(setup)
    : invalid('setup.refused_addresses holds only hosts with their ports.');
}
