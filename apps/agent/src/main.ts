// The reference agent as a program: speaks ACP on its standard streams, as every agent that a
// runner starts does, until the runner closes them.
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { createReferenceAgent } from './acp.ts';
import { defaultLimits } from './limits.ts';
import { modelProviderOf } from './model/index.ts';
import { parseSettings } from './settings.ts';

const settings = parseSettings(process.env);
if (settings.ok) {
  const agent = createReferenceAgent({
    model: modelProviderOf(settings.value, defaultLimits.silenceMs),
    contextTokens: settings.value.contextTokens,
    limits: defaultLimits,
  });
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  await agent.connect(stream).closed;
} else {
  process.stderr.write(`${settings.error.message}\n`);
  process.exitCode = 1;
}
