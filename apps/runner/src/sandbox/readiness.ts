// Whether the sandbox may be used now (ADR 0045). The launcher checks its own container; this checks
// it from the runner's side, by trying to get out of it. A program started inside must fail to reach
// the crewboard server directly, an address the runner itself is using, and to look up a name
// outside. It runs once for each start of the launcher. Until it passes the runner claims nothing,
// and says so once, not at every poll.
import { lookup } from 'node:dns/promises';
import type { RunnerProblem } from '@crewboard/domain';
import { z } from 'zod';
import { runToEnd } from '../programs.ts';
import { SandboxOutdated, type Sandbox, type SandboxGreeting } from './client.ts';

/** A name every resolver that reaches the internet can look up; reserved for examples. */
const outsideName = 'example.com';
const probeTimeoutMs = 30_000;

/**
 * Tries both ways out, and prints which worked. A try that takes too long did not. The address and
 * the port are arguments: nothing is put into the script's text.
 */
const probe = `
const { connect } = require('node:net');
const { lookup } = require('node:dns');
const [host, port, name] = process.argv.slice(1);
const within = (ms, attempt) => new Promise((resolve) => {
  setTimeout(resolve, ms, false).unref();
  attempt(resolve);
});
Promise.all([
  within(3000, (done) => {
    const socket = connect({ host, port: Number(port) });
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  }),
  within(8000, (done) => lookup(name, (error) => done(!error))),
]).then(([address, dns]) => {
  process.stdout.write(JSON.stringify({ address, dns }));
  process.exit(0);
});
setInterval(() => {}, 1000);
`;

const probeSchema = z.strictObject({ address: z.boolean(), dns: z.boolean() });

export interface ReadinessLog {
  info(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface SandboxReadiness {
  /** Whether jobs may be claimed now. Never throws. */
  isReady(signal: AbortSignal): Promise<boolean>;
  /** What the last check found that only a person can put right; the Agents page shows it. */
  problem(): RunnerProblem | null;
}

export interface ReadinessDeps {
  readonly sandbox: Sandbox;
  readonly serverUrl: string;
  readonly log: ReadinessLog;
  /** Where the server's name leads, as the runner sees it. Tests pass their own. */
  readonly resolve?: (host: string) => Promise<string>;
}

/** What the probe found open, or that it could not say; undefined when both ways are shut. */
async function wayOut(deps: ReadinessDeps, signal: AbortSignal): Promise<string | undefined> {
  const server = new URL(deps.serverUrl);
  const host = server.hostname.replace(/^\[|\]$/g, '');
  const resolve = deps.resolve ?? (async (name: string) => (await lookup(name)).address);
  const port = server.port === '' ? (server.protocol === 'https:' ? '443' : '80') : server.port;
  const run = await runToEnd({
    command: ['node', '-e', probe, '--', await resolve(host), port, outsideName],
    cwd: '/',
    env: {},
    timeoutMs: probeTimeoutMs,
    maxOutputBytes: 4096,
    maxOutputChars: 1000,
    signal,
    start: deps.sandbox.start,
  });
  let output: unknown;
  try {
    output = JSON.parse(run.outputTail);
  } catch {
    return 'its check could not run inside it';
  }
  const found = probeSchema.safeParse(output);
  if (!found.success) {
    return 'its check could not run inside it';
  }
  if (found.data.address) {
    return 'a program in it can reach the crewboard server without the runner';
  }
  return found.data.dns ? 'a program in it can look up names outside' : undefined;
}

export function createReadiness(deps: ReadinessDeps): SandboxReadiness {
  let passed: SandboxGreeting['instance'] | undefined;
  let lastProblem: string | undefined;
  let isOutdated = false;

  async function check(signal: AbortSignal): Promise<string | undefined> {
    try {
      const { instance } = await deps.sandbox.greet(signal);
      isOutdated = false;
      if (instance === passed) {
        return undefined;
      }
      const found = await wayOut(deps, signal);
      if (found === undefined) {
        passed = instance;
      }
      return found;
    } catch (error) {
      isOutdated = error instanceof SandboxOutdated;
      return error instanceof Error ? error.message : 'the check failed';
    }
  }

  return {
    isReady: async (signal) => {
      const found = await check(signal);
      if (signal.aborted) {
        return false;
      }
      if (found !== undefined && found !== lastProblem) {
        deps.log.error(
          { problem: found },
          'the sandbox is not usable; claiming no job until it is',
        );
      } else if (found === undefined && lastProblem !== undefined) {
        deps.log.info({}, 'the sandbox is usable again');
      }
      lastProblem = found;
      return found === undefined;
    },
    problem: () => (isOutdated ? 'sandbox_outdated' : null),
  };
}
