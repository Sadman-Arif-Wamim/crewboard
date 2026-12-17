// The simulated agent as a program: speaks ACP as newline-delimited JSON on stdin and stdout, as
// every ACP agent a runner starts does, and plays the built-in scripts. Diagnostics go to stderr
// only, because stdout carries the protocol. Run it as `node <this file> [--seed <n>]`; the
// runner starts it this way when no other agent is configured.
//
// It exits once its client closes stdin, so a runner that stops it needs no signal.
import { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { createSimAgent } from './agent.ts';
import { builtInScripts } from './built-in-scripts.ts';

const maxSeed = 0xffff_ffff;

/** The seed from `--seed`, 0 unless given; undefined if it is not an unsigned 32-bit integer. */
function seedOf(argv: readonly string[]): number | undefined {
  let values: { readonly seed?: string | undefined };
  try {
    ({ values } = parseArgs({ args: [...argv], options: { seed: { type: 'string' } } }));
  } catch {
    return undefined;
  }
  if (values.seed === undefined) {
    return 0;
  }
  const seed = Number(values.seed);
  return /^\d+$/.test(values.seed) && seed <= maxSeed ? seed : undefined;
}

async function main(): Promise<void> {
  const seed = seedOf(process.argv.slice(2));
  if (seed === undefined) {
    process.stderr.write(`--seed must be a whole number from 0 to ${String(maxSeed)}.\n`);
    process.exitCode = 2;
    return;
  }
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  const connection = createSimAgent({ scripts: builtInScripts(), seed }).connect(stream);
  await connection.closed;
}

await main();
