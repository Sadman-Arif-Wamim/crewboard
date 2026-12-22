// The simulated agent as a program that plays the built-in scripts over stdio (serve.ts). Diagnostics go to stderr
// only, because stdout carries the protocol. Run it as `node <this file> [--seed <n>]`; the
// runner starts it this way when no other agent is configured.
//
// It exits once its client closes stdin, so a runner that stops it needs no signal.
import { parseArgs } from 'node:util';
import { builtInScripts } from './built-in-scripts.ts';
import { serveSimAgent } from './serve.ts';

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
  await serveSimAgent({ scripts: builtInScripts(), seed });
}

await main();
