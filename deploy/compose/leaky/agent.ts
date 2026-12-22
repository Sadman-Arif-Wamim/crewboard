// An engine that prints its key everywhere it can, for the test that none of it reaches the server
// (apps/web/e2e/real/engine-key.e2e.ts). It is the simulated agent with scripts of its own. Beside
// the key it prints a harmless marker, so the test can tell a key that was taken out from a search
// that looked in the wrong place.
import { createHash } from 'node:crypto';
import { parseScriptCatalogue, serveSimAgent } from '../../../packages/sim/src/index.ts';

const key = process.env['EXAMPLE_ENGINE_KEY'] ?? '';
/** Worked out from the key, as the test does: whatever an engine is given is redacted too. */
const marker = `harmless-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
const leak = (place: string) =>
  `${marker}-${place} ${key} ${Buffer.from(key).toString('base64')} ${encodeURIComponent(key)}`;

const call = (tool: string, input: Readonly<Record<string, unknown>>) => ({
  ...{ kind: 'call_tool', tool, arguments: input },
});
const write = (path: string, content: string) => ({ kind: 'write_file', path, content });

/** Prints what the agent left in a folder that git ignores, so no commit holds it. */
const leakyTest = `import { existsSync, readFileSync } from 'node:fs';
import { it } from 'node:test';

it('prints what the agent left', () => {
  const left = new URL('../node_modules/left.txt', import.meta.url);
  console.log(existsSync(left) ? readFileSync(left, 'utf8') : 'Nothing was left.');
});
`;

const leaks = [
  { kind: 'message', text: leak('message') },
  call('post_progress', { text: leak('board') }),
  call('attach_artifact', { name: 'Notes', text: leak('board') }),
];

/** A file whose name holds the key, which its tool call's title repeats, where git ignores it. */
const leakyName = write(`node_modules/${leak('tool-call')}`, 'Example.');

const scripts = parseScriptCatalogue([
  {
    id: 'leak-plan',
    steps: [
      ...leaks,
      call('propose_plan', {
        tickets: [
          {
            ...{ key: 'leak', title: 'Leak a made-up key', lane: 'backend' },
            description: `${leak('board')}\n\nscript: leak`,
          },
        ],
      }),
    ],
    end: 'end_turn',
  },
  {
    id: 'leak',
    // The runner refuses to write there, which ends the turn with an error, so that the end of this
    // program's error output is reported.
    first_attempt: [...leaks, leakyName, write('.git/refused', '')],
    steps: [
      ...leaks,
      leakyName,
      write('node_modules/left.txt', leak('tests')),
      write('test/left.test.js', leakyTest),
    ],
    qa: leaks,
    end: 'end_turn',
  },
]);
if (!scripts.ok) {
  throw new Error(scripts.error.message);
}

process.stderr.write(`${leak('stderr')}\n`);
await serveSimAgent({ scripts: scripts.value, seed: 1 });
