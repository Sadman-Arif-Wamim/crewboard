// Keeps a run's capability token, and what an engine is started with (ADR 0043), out of what the
// runner forwards and reports (P1-31). The agent
// holds the token, so anything it says may repeat it: its messages, its tool calls' titles, its
// error output and what its code prints under test. This guards against an accident, such as an
// agent printing its configuration. An agent that means to leak its token can write it another
// way; the token's short life and narrow reach are what limit that (ADR 0031).
import type { SessionUpdate } from '@agentclientprotocol/sdk';

const replacement = '[redacted]';

/** A shorter part of a command or value, such as `--acp` or `true`, is ordinary text. */
const minSecretLength = 8;

/**
 * The shortest piece at the edge of a text that counts as a cut-off token. Shorter ones are
 * ordinary text: a token starts with `ey`, and so do words.
 */
const minFragmentLength = 16;

export interface Redactor {
  /** `text` without the token, its signature, the other secrets, or a piece cut off at an edge. */
  redact(text: string): string;
  /** How long an ending of `text` could be the start of the token or of another secret. */
  heldLength(text: string): number;
}

/** The length of the longest ending of `text` that a secret starts with, short of a whole one. */
function longestOverlap(text: string, secret: string): number {
  for (let length = Math.min(text.length, secret.length - 1); length > 0; length -= 1) {
    if (text.endsWith(secret.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

const reversed = (text: string) => Array.from(text).reverse().join('');

/** Redacts the run's token and `others`, the parts of its engine's command and its variables' values. */
export function createRedactor(token: string, others: readonly string[] = []): Redactor {
  const secrets = [
    token,
    // The signature alone too: without it the rest of a token is no token.
    token.slice(token.lastIndexOf('.') + 1),
    // The longest first, so one that is part of another does not leave the rest of it behind.
    ...others
      .filter((secret) => secret.length >= minSecretLength)
      .toSorted((left, right) => right.length - left.length),
  ];
  const heldLength = (text: string) =>
    Math.max(...secrets.map((secret) => longestOverlap(text, secret)));
  return {
    heldLength,
    redact: (text) => {
      // A tail of output may begin inside the token: the question of heldLength, asked backwards.
      const start = longestOverlap(reversed(text.slice(0, token.length)), reversed(token));
      const whole = start >= minFragmentLength ? replacement + text.slice(start) : text;
      const clean = secrets.reduce((rest, secret) => rest.replaceAll(secret, replacement), whole);
      const end = heldLength(clean);
      return end >= minFragmentLength ? clean.slice(0, -end) + replacement : clean;
    },
  };
}

export interface UpdateRedactor {
  record(update: SessionUpdate): void;
  /** Passes on what was held back; call it when the session ends. */
  end(): void;
}

type ChunkKind = 'agent_message_chunk' | 'agent_thought_chunk';

/**
 * Redacts session updates before they reach `record`. An agent's text arrives in chunks that may
 * split the token anywhere, so an ending that could be the token's start waits for the next chunk.
 */
export function redactUpdates(
  redactor: Redactor,
  record: (update: SessionUpdate) => void,
): UpdateRedactor {
  let held: { readonly kind: ChunkKind; readonly text: string } | undefined;

  const pass = (kind: ChunkKind, text: string) => {
    const clean = redactor.redact(text);
    if (clean !== '') {
      record({ sessionUpdate: kind, content: { type: 'text', text: clean } });
    }
  };
  const end = () => {
    const last = held;
    held = undefined;
    if (last !== undefined) {
      pass(last.kind, last.text);
    }
  };

  return {
    end,
    record: (update) => {
      switch (update.sessionUpdate) {
        case 'agent_message_chunk':
        case 'agent_thought_chunk': {
          if (update.content.type !== 'text') {
            return;
          }
          const kind = update.sessionUpdate;
          if (held !== undefined && held.kind !== kind) {
            end();
          }
          const text = (held?.text ?? '') + update.content.text;
          const cut = text.length - redactor.heldLength(text);
          held = cut === text.length ? undefined : { kind, text: text.slice(cut) };
          pass(kind, text.slice(0, cut));
          return;
        }
        case 'tool_call':
          end();
          record({
            ...update,
            toolCallId: redactor.redact(update.toolCallId),
            title: redactor.redact(update.title),
          });
          return;
        case 'tool_call_update':
          end();
          record({
            ...update,
            toolCallId: redactor.redact(update.toolCallId),
            ...(typeof update.title === 'string' ? { title: redactor.redact(update.title) } : {}),
          });
          return;
        case 'plan':
          end();
          record({
            ...update,
            entries: update.entries.map((entry) => ({
              ...entry,
              content: redactor.redact(entry.content),
            })),
          });
          return;
        case 'user_message_chunk':
        case 'plan_update':
        case 'plan_removed':
        case 'available_commands_update':
        case 'current_mode_update':
        case 'config_option_update':
        case 'session_info_update':
        case 'usage_update':
        case 'notice':
        case 'compaction_update':
        case 'compaction_summary_chunk':
        case 'subagent_update':
        case 'session_message':
        case 'session_message_chunk':
          // The progress recorder forwards nothing of the other kinds, so neither does this.
          return;
      }
    },
  };
}
