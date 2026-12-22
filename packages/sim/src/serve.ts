// The simulated agent as a program: speaks ACP as newline-delimited JSON on stdin and stdout, as
// every ACP agent a runner starts does.
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { createSimAgent, type SimAgentOptions } from './agent.ts';

/** Serves one client on this process's standard streams, until it closes stdin. */
export async function serveSimAgent(options: SimAgentOptions): Promise<void> {
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  await createSimAgent(options).connect(stream).closed;
}
