// Determinism: the same script and seed give the same session, update for update, whatever the
// script and seed are.
import { join } from 'node:path';
import { client, PROTOCOL_VERSION, type SessionUpdate } from '@agentclientprotocol/sdk';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createSimAgent } from './agent.ts';
import { parseSessionScript, scriptEndReasons, type SessionScript } from './script.ts';

const cwd = join('/', 'workspace', 'example');

/** Everything the client saw, in order: updates, writes and the stop reason. */
async function transcript(script: SessionScript, seed: number): Promise<readonly unknown[]> {
  const seen: unknown[] = [];
  const app = client().onRequest('fs/write_text_file', ({ params }) => {
    seen.push({ write: params.path, content: params.content });
    return {};
  });
  const agentApp = createSimAgent({ scripts: new Map([[script.id, script]]), seed });
  return app.connectWith(agentApp, async (context) => {
    await context.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { writeTextFile: true } },
    });
    const session = await context.buildSession(cwd).start();
    const answered = session.prompt(`script: ${script.id}`);
    for (;;) {
      const message = await session.nextUpdate();
      if (message.kind === 'stop') {
        await answered;
        seen.push({ stop: message.stopReason });
        return seen;
      }
      const update: SessionUpdate = message.update;
      seen.push(update);
    }
  });
}

const text = fc.string({ minLength: 1, maxLength: 80, unit: 'grapheme' });
const step = fc.oneof(
  fc.record({ kind: fc.constant('message'), text }),
  fc.record({ kind: fc.constant('thought'), text }),
  fc.record({
    kind: fc.constant('write_file'),
    path: fc.stringMatching(/^[a-z]{1,8}(\/[a-z]{1,8}){0,2}\.txt$/),
    content: fc.string({ maxLength: 200 }),
  }),
);
const script = fc
  .record({
    id: fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/),
    steps: fc.array(step, { maxLength: 6 }),
    end: fc.constantFrom(...scriptEndReasons),
  })
  .map((input) => {
    const parsed = parseSessionScript(input);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    return parsed.value;
  });

describe('the simulated agent', () => {
  it('gives the same session for the same script and seed', async () => {
    await fc.assert(
      fc.asyncProperty(script, fc.integer({ min: 0, max: 0xffffffff }), async (played, seed) => {
        expect(await transcript(played, seed)).toEqual(await transcript(played, seed));
      }),
      { numRuns: 40 },
    );
  });
});
