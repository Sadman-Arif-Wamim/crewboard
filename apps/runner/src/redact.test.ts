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

  it('leaves ordinary text alone, though it starts or ends like a token', () => {
    for (const text of ['', 'key', 'They said ey', '9 of 789', 'An example']) {
      expect(redactor.redact(text)).toBe(text);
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
