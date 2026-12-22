import type { SessionUpdate } from '@agentclientprotocol/sdk';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRedactor, redactUpdates } from './redact.ts';

/** Shaped like a token, and no token: each part says what it stands for. */
const signature = 'example-signature-that-signs-nothing-0123456789';
const token = `eyExampleHeaderOfNoToken.eyExamplePayloadOfNoToken.${signature}`;
const redactor = createRedactor(token);

const chunk = (
  text: string,
  kind: 'agent_message_chunk' | 'agent_thought_chunk' = 'agent_message_chunk',
): SessionUpdate => ({ sessionUpdate: kind, content: { type: 'text', text } });

/** What `updates` become, as [kind, text] for chunks and as they are otherwise. */
function redacted(updates: readonly SessionUpdate[]): readonly SessionUpdate[] {
  const recorded: SessionUpdate[] = [];
  const updateRedactor = redactUpdates(redactor, (update) => recorded.push(update));
  for (const update of updates) {
    updateRedactor.record(update);
  }
  updateRedactor.end();
  return recorded;
}

const textOf = (updates: readonly SessionUpdate[]) =>
  updates
    .flatMap((update) =>
      update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
        ? [update.content.text]
        : [],
    )
    .join('');

describe('createRedactor', () => {
  it('removes the token, and its signature on its own', () => {
    expect(redactor.redact(`Use ${token}, or ${signature}.`)).toBe(
      'Use [redacted], or [redacted].',
    );
  });

  it('removes a piece of the token that a cut left at either edge', () => {
    expect(redactor.redact(`${token.slice(30)} then ${token.slice(0, 40)}`)).toBe(
      '[redacted] then [redacted]',
    );
    expect(redactor.redact(`${signature.slice(-20)}\nend`)).toBe('[redacted]\nend');
  });

  it('removes the longer parts of an engine’s command and its variables’ values too', () => {
    const own = createRedactor(token, [
      '--acp',
      '/opt/example',
      '/opt/example/agent',
      'example-key',
    ]);
    expect(own.redact('Ran /opt/example/agent --acp in /opt/example with example-key.')).toBe(
      'Ran [redacted] --acp in [redacted] with [redacted].',
    );
    expect(own.heldLength('Its key is example-')).toBe('example-'.length);
  });

  it('removes a secret in each encoding, and wherever it stands in base64', () => {
    const secret = 'exämple/key+with "quotes"\nand lines?';
    const own = createRedactor(token, [secret]);
    const json = JSON.stringify(secret).slice(1, -1);
    for (const form of [
      ...[secret, json, json.replace('ä', String.raw`\u00e4`), encodeURIComponent(secret)],
      ...[new URLSearchParams({ a: secret }).toString().slice(2)],
      ...[Buffer.from(secret).toString('base64'), Buffer.from(secret).toString('base64url')],
    ]) {
      expect(own.redact(`before ${form} after`), form).toBe('before [redacted] after');
    }
    for (const user of ['', 'a', 'ab', 'abc']) {
      const basic = Buffer.from(`${user}:${secret}:${user}`).toString('base64');
      const clean = own.redact(`Basic ${basic} end`);
      // At most the characters that hold bits of what is around the secret are left.
      expect(clean, user).toMatch(/^Basic .{0,6}\[redacted\].{0,8} end$/);
    }
  });

  it('keeps no part of a secret that another one overlaps or follows', () => {
    const own = createRedactor(token, ['example-first', 'first-example', 'key-ending-in-ey']);
    expect(own.redact('An example-first-example.')).toBe('An [redacted].');
    // It ends as the token starts; cutting there would let its first part through.
    const text = 'Use key-ending-in-ey';
    expect(own.heldLength(text)).toBe('key-ending-in-ey'.length);
  });

  it('leaves ordinary text alone, though it starts or ends like a token', () => {
    for (const text of ['', 'key', 'They said ey', '9 of 789', 'An example']) {
      expect(redactor.redact(text)).toBe(text);
    }
  });
});

/** Key-shaped texts, put together here so that no scanner takes this file for a leak. */
const letters = 'Example0Example1Example2Example3Example4';
const dashes = '-'.repeat(5);
const keyBlock = (lineBreak: string) =>
  [
    `${dashes}BEGIN EXAMPLE PRIVATE KEY${dashes}`,
    ...['Proc-Type: 4,ENCRYPTED', letters, `${letters}==`],
    `${dashes}END EXAMPLE PRIVATE KEY${dashes}`,
  ].join(lineBreak);
const jsonPart = (part: string) => ['ey', 'J', part].join('');
const keyLike: readonly (readonly [string, string])[] = [
  ['a model provider’s key', ['sk', 'example', letters].join('-')],
  ['a GitHub token', ['ghp', letters].join('_')],
  ['a GitLab token', ['glpat', letters].join('-')],
  ['a Slack token', ['xoxb', letters].join('-')],
  ['an AWS key ID', ['AK', 'IA', 'EXAMPLE0'.repeat(2)].join('')],
  ['a Google key', ['AI', 'za', letters].join('')],
  ['a runner’s credential', ['crewboard', 'runner', letters].join('_')],
  ['a JSON web token', [jsonPart(letters), jsonPart(letters), letters].join('.')],
  ['a private key', keyBlock('\n')],
  ['a private key in JSON', keyBlock(String.raw`\n`)],
];

describe('patterns', () => {
  it.each(keyLike)('removes %s that it was not told of', (_what, key) => {
    expect(redactor.redact(`before ${key} after`)).toBe('before [redacted] after');
    expect(redactor.redact(`key="${key}"`)).toBe('key="[redacted]"');
  });

  it('removes a bearer token and keeps the word', () => {
    expect(redactor.redact(`Authorization: Bearer ${letters}\n`)).toBe(
      'Authorization: Bearer [redacted]\n',
    );
  });

  it('removes a private key whose end is missing, and no more than looks like one', () => {
    const [begin] = keyBlock('\n').split('\n');
    expect(redactor.redact(`${begin ?? ''}\n${letters}\n${letters}`)).toBe('[redacted]');
    expect(redactor.redact(`a ${begin ?? ''}\n${letters}. Then (more).`)).toBe(
      'a [redacted]. Then (more).',
    );
  });

  it('leaves words and settings alone', () => {
    for (const text of [
      'The sk-loading-spinner-container class and a risk-based-approach-to-everything-1',
      'npm_config_registry, npm_package_version and a bearer of good news arrived here',
      '--- a list, then ----- and ----- BEGIN',
      'Bearer authentication-with-capability-tokens',
    ]) {
      expect(redactor.redact(text)).toBe(text);
    }
  });

  it('is done in time with long hostile texts', () => {
    for (const part of ['sk-', '-----BEGIN PRIVATE KEY-----', 'bearer ', 'eyJ.', '\\n-', 'a']) {
      const text = part.repeat(Math.ceil(1_000_000 / part.length));
      expect(redactor.redact(text).length).toBeGreaterThan(0);
      // Held back only for as long as a real key could be.
      expect(redactor.heldLength(text), part).toBeLessThan(25_000);
    }
  });
});

describe('redactUpdates', () => {
  it('finds the token however chunks split it, and changes nothing else', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        fc.array(fc.integer({ min: 1, max: 30 }), { minLength: 1, maxLength: 12 }),
        (before, after, lengths) => {
          const whole = `${before} ${token} ${after}`;
          const updates: SessionUpdate[] = [];
          for (let start = 0, n = 0; start < whole.length; n += 1) {
            const length = lengths[n % lengths.length] ?? 1;
            updates.push(chunk(whole.slice(start, start + length)));
            start += length;
          }
          expect(textOf(redacted(updates))).toBe(`${before} [redacted] ${after}`);
        },
      ),
    );
  });

  it.each([...keyLike, ['a bearer token', `Bearer ${letters}`] as const])(
    'finds %s however chunks split it',
    (_what, key) => {
      fc.assert(
        fc.property(
          fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 12 }),
          (lengths) => {
            const whole = `before ${key} after`;
            const updates: SessionUpdate[] = [];
            for (let start = 0, n = 0; start < whole.length; n += 1) {
              const length = lengths[n % lengths.length] ?? 1;
              updates.push(chunk(whole.slice(start, start + length)));
              start += length;
            }
            expect(textOf(redacted(updates))).toBe(redactor.redact(whole));
          },
        ),
      );
    },
  );

  it('keeps the order when thoughts and messages alternate', () => {
    expect(
      redacted([chunk('Done'), chunk('Reading the', 'agent_thought_chunk'), chunk(' All done.')]),
    ).toEqual([
      chunk('Don'),
      chunk('e'),
      chunk('Reading th', 'agent_thought_chunk'),
      chunk('e', 'agent_thought_chunk'),
      chunk(' All done.'),
    ]);
  });

  it('removes the start of a token that a thought interrupts', () => {
    const updates = redacted([
      chunk(`It is ${token.slice(0, 60)}`),
      chunk('Hm.', 'agent_thought_chunk'),
    ]);
    expect(textOf(updates)).toBe('It is [redacted]');
  });

  it('redacts tool calls and plans', () => {
    const updates = redacted([
      { sessionUpdate: 'tool_call', toolCallId: token, title: `Call with ${token}` },
      { sessionUpdate: 'tool_call_update', toolCallId: token, title: `Called with ${token}` },
      { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'completed' },
      {
        sessionUpdate: 'plan',
        entries: [{ content: `Use ${signature}`, priority: 'high', status: 'pending' }],
      },
    ]);
    expect(updates).toEqual([
      { sessionUpdate: 'tool_call', toolCallId: '[redacted]', title: 'Call with [redacted]' },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: '[redacted]',
        title: 'Called with [redacted]',
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'completed' },
      {
        sessionUpdate: 'plan',
        entries: [{ content: 'Use [redacted]', priority: 'high', status: 'pending' }],
      },
    ]);
  });
});
