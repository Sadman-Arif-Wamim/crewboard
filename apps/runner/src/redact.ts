// Keeps secrets out of what the runner forwards and reports: the run's capability token (P1-31),
// what an engine is started with (ADR 0043), and anything shaped like a well-known kind of key (ADR
// 0046). The agent holds the first two, so anything it says may repeat them: its messages, its tool
// calls, its error output and what its code prints under test. They are found as they are and in the
// encodings programs commonly print. This guards against an accident, such as an agent printing its
// configuration. An agent that means to leak a secret can write it another way; the token's short
// life and the engine's list of addresses are what limit that (ADRs 0031, 0045).
import type { SessionUpdate } from '@agentclientprotocol/sdk';

const replacement = '[redacted]';

/** A shorter part of a command or value, such as `--acp` or `true`, is ordinary text. */
export const minSecretLength = 8;

/**
 * The shortest piece at the edge of a text that counts as a cut-off secret. Shorter ones are
 * ordinary text: a token starts with `ey`, and so do words.
 */
const minFragmentLength = 16;

/**
 * What base64 text holds of `bytes`, wherever they stand in what was encoded, such as after a user
 * name in a Basic header. Each of the three alignments gives other characters; those at the ends
 * that also depend on the neighbouring bytes are left out.
 */
function base64Of(bytes: Buffer): readonly string[] {
  const inside = [0, 1, 2].map((before) => {
    const encoded = Buffer.concat([Buffer.alloc(before), bytes]).toString('base64');
    return encoded.slice(
      before === 0 ? 0 : before + 1,
      Math.floor(((before + bytes.length) * 8) / 6),
    );
  });
  const alone = bytes.toString('base64');
  const forms = [alone, alone.replace(/=+$/, ''), ...inside];
  return [...forms, ...forms.map((form) => form.replaceAll('+', '-').replaceAll('/', '_'))];
}

/** JSON as writers that keep to ASCII write it. */
const asciiOnly = (json: string) =>
  json.replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

/** The ways `secret` is looked for: as it is, JSON-escaped, URL-encoded and in base64. */
export function formsOf(secret: string): readonly string[] {
  const text = secret.trim();
  if (text.length < minSecretLength) {
    return [];
  }
  const wellFormed = text.toWellFormed();
  const json = JSON.stringify(text).slice(1, -1);
  const url = encodeURIComponent(wellFormed);
  const forms = [
    text,
    text.replace(/\r\n?/g, '\n'),
    json,
    asciiOnly(json),
    url,
    url.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()),
    // As a form sends it: a space as +.
    new URLSearchParams([['', wellFormed]]).toString().slice(1),
    ...base64Of(Buffer.from(text, 'utf8')),
  ];
  return [...new Set(forms)].filter((form) => form.length >= minSecretLength);
}

/** Longer than any real key, so no pattern reads, or holds back, an endless text. */
const maxKeyLength = 4_096;
/** A private key of 16,384 bits takes some 13,000 characters. */
const maxKeyBlockLength = 20_000;

/** A kind of key that starts with letters of its own. */
interface KeyShape {
  readonly prefix: string;
  /** What follows the prefix in a whole key. */
  readonly rest: string;
  /** What may follow the prefix while the key is still arriving. */
  readonly tail: string;
}

const shape = (prefix: string, min: number, tail = '[A-Za-z0-9]'): KeyShape => ({
  ...{ prefix, tail, rest: `${tail}{${String(min)},${String(maxKeyLength)}}` },
});

const keyShapes: readonly KeyShape[] = [
  // Used by several model providers. A digit tells one from words joined by hyphens.
  {
    ...{ prefix: 'sk-', tail: '[\\w-]' },
    rest: `(?=[\\w-]{0,${String(maxKeyLength)}}\\d)[\\w-]{20,${String(maxKeyLength)}}`,
  },
  ...['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_'].map((prefix) => shape(prefix, 16)),
  ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'npm_', 'hf_'].map((prefix) => shape(prefix, 30)),
  shape('github_pat_', 22, '\\w'),
  shape('glpat-', 20, '[\\w-]'),
  ...['xoxa-', 'xoxb-', 'xoxe-', 'xoxp-', 'xoxr-', 'xoxs-'].map((prefix) =>
    shape(prefix, 20, '[A-Za-z0-9-]'),
  ),
  shape('AIza', 30, '[\\w-]'),
  shape('AKIA', 16, '[A-Z0-9]'),
  shape('ASIA', 16, '[A-Z0-9]'),
  shape('crewboard_runner_', 32, '[\\w-]'),
  // A JSON web token: a header and a payload, each JSON in base64, and a signature.
  {
    ...{ prefix: 'eyJ', tail: '[\\w.-]' },
    rest: '[\\w-]{8,4096}\\.eyJ[\\w-]{8,4096}\\.[\\w-]{8,4096}',
  },
];

/** `word`'s beginnings, short of the whole. */
const beginningsOf = (word: string) =>
  Array.from({ length: word.length - 1 }, (_, index) => word.slice(0, index + 1));

/** Where a key can start: not inside a word, but after a line break that JSON wrote as `\n`. */
const keyStart = '(?<=^|[^\\w-]|\\\\[nrt])';
const bearerText = `[\\w.~+/-]`;
const keyBlockStart = '-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----';
/** Base64, line breaks as they are or as JSON writes them, and headers; never the end line. */
const keyBlockBody = `(?:[A-Za-z0-9+/=\\s\\\\:,]|-(?!----)){0,${String(maxKeyBlockLength)}}`;

/** Whole keys. A private key without its end line counts up to where it stops looking like one. */
const wholeKeys: readonly RegExp[] = [
  new RegExp(`${keyStart}(?:${keyShapes.map((key) => key.prefix + key.rest).join('|')})`, 'g'),
  new RegExp(
    `(?<=\\bbearer\\s{1,4})(?=${bearerText}{0,${String(maxKeyLength)}}\\d)${bearerText}{16,${String(maxKeyLength)}}={0,2}`,
    'gi',
  ),
  new RegExp(
    `${keyBlockStart}${keyBlockBody}(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----)?`,
    'g',
  ),
];

/** Whether a part of `text` is shaped like a well-known kind of key. */
export function holdsKeyShape(text: string): boolean {
  return wholeKeys.some((pattern) => text.search(pattern) !== -1);
}

/** Endings that more text could make a key, or a longer one. */
const unfinishedKeys: readonly RegExp[] = [
  new RegExp(
    `${keyStart}(?:${[
      ...keyShapes.map((key) => `${key.prefix}${key.tail}{0,${String(maxKeyLength)}}`),
      ...new Set(keyShapes.flatMap((key) => beginningsOf(key.prefix))),
    ].join('|')})$`,
  ),
  new RegExp(
    `\\b(?:bearer(?:\\s{1,4}${bearerText}{0,${String(maxKeyLength)}}={0,2})?|${beginningsOf('bearer').join('|')})$`,
    'i',
  ),
  new RegExp(`${keyBlockStart}${keyBlockBody}(?:-----[A-Z ]{0,60}-{0,4})?$`),
  /(?:-----[A-Z ]{0,60}-{0,4}|-{1,4})$/,
];

/** A part of a text, from `start` up to `end`. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** Every place `form` stands in `text`, overlapping ones too. */
function placesOf(text: string, form: string): readonly Span[] {
  const spans: Span[] = [];
  for (let start = text.indexOf(form); start !== -1; start = text.indexOf(form, start + 1)) {
    spans.push({ start, end: start + form.length });
  }
  return spans;
}

/** The spans in order, with those that overlap joined. */
function joined(spans: readonly Span[]): readonly Span[] {
  const result: Span[] = [];
  for (const span of spans.toSorted((left, right) => left.start - right.start)) {
    const last = result.at(-1);
    if (last !== undefined && span.start < last.end) {
      result[result.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      result.push(span);
    }
  }
  return result;
}

/** The length of the longest ending of `text` that `form` starts with, short of a whole one. */
function cutOffAtEnd(text: string, form: string): number {
  const tail = text.slice(-(form.length - 1));
  const first = form.charAt(0);
  for (let at = tail.indexOf(first); at !== -1; at = tail.indexOf(first, at + 1)) {
    if (form.startsWith(tail.slice(at))) {
      return tail.length - at;
    }
  }
  return 0;
}

/** The length of the longest beginning of `text` that `form` ends with, short of a whole one. */
function cutOffAtStart(text: string, form: string): number {
  const last = form.slice(-1);
  for (let length = Math.min(text.length, form.length - 1); length > 0; length -= 1) {
    if (text.charAt(length - 1) === last && form.endsWith(text.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

export interface Redactor {
  /** `text` without the secrets, whole or cut off at an edge, in any form, or anything like a key. */
  readonly redact: (text: string) => string;
  /** How long an ending of `text` could be the start of a secret that more text completes. */
  readonly heldLength: (text: string) => number;
}

/** Redacts the run's token and `others`, the parts of its engine's command and its variables' values. */
export function createRedactor(token: string, others: readonly string[] = []): Redactor {
  // The signature alone too: without it the rest of a token is no token.
  const signature = token.slice(token.lastIndexOf('.') + 1);
  const forms = [...new Set([token, signature, ...others].flatMap(formsOf))];

  const secretsIn = (text: string) =>
    joined([
      ...forms.flatMap((form) => placesOf(text, form)),
      ...wholeKeys.flatMap((pattern) =>
        Array.from(text.matchAll(pattern), ({ index, 0: { length } }) => ({
          ...{ start: index, end: index + length },
        })),
      ),
    ]);

  return {
    heldLength: (text) => {
      const unfinished = [
        ...forms.map((form) => text.length - cutOffAtEnd(text, form)),
        ...unfinishedKeys.map((pattern) => pattern.exec(text)?.index ?? text.length),
      ];
      const cut = Math.min(text.length, ...unfinished);
      // Never through a whole secret: its first part would pass for ordinary text.
      const through = secretsIn(text).find(({ start, end }) => start < cut && cut < end);
      return text.length - (through?.start ?? cut);
    },
    redact: (text) => {
      if (text.length < minSecretLength) {
        return text;
      }
      const start = Math.max(0, ...forms.map((form) => cutOffAtStart(text, form)));
      const end = Math.max(0, ...forms.map((form) => cutOffAtEnd(text, form)));
      const spans = joined([
        ...secretsIn(text),
        ...(start >= minFragmentLength ? [{ start: 0, end: start }] : []),
        ...(end >= minFragmentLength ? [{ start: text.length - end, end: text.length }] : []),
      ]);
      let clean = '';
      let from = 0;
      for (const span of spans) {
        clean += text.slice(from, span.start) + replacement;
        from = span.end;
      }
      return clean + text.slice(from);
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
 * split a secret anywhere, so an ending that could be a secret's start waits for the next chunk.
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
