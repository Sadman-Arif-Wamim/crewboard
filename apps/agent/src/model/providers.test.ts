// Both ways of talking to a model, against a small server of the test's own.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentSettings } from '../settings.ts';
import { modelProviderOf } from './index.ts';

/** Words that must not be in any failure: the model's name, its key, and what the server says. */
const secretWords = ['example-model', 'example-client-secret', 'example-server-text', '127.0.0.1'];

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
});

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

/** A model's server that answers every request with `answer`; answers its address and requests. */
async function aServer(answer: (response: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      const { method, url, headers } = request;
      seen.push({ method, url, authorization: headers.authorization, body: JSON.parse(body) });
      answer(response);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  // Safe: a server listening on a TCP port has an AddressInfo.
  const { port } = server.address() as AddressInfo;
  return { seen, port, url: `http://127.0.0.1:${String(port)}` };
}

const request = {
  messages: [{ role: 'user', content: 'Say hello — in JSON.' }],
  ...{ name: 'hello', schema: { type: 'object' } },
} as const;

function ask(
  provider: AgentSettings['provider'],
  url: string,
  options: { silenceMs?: number; signal?: AbortSignal; onText?: () => void } = {},
) {
  const settings = {
    ...{ provider, url, model: 'example-model', apiKey: 'example-client-secret' },
    contextTokens: 16_384,
  };
  return modelProviderOf(settings, options.silenceMs ?? 5_000).ask(request, {
    signal: options.signal ?? new AbortController().signal,
    onText: options.onText ?? (() => undefined),
  });
}

/** Writes the parts one at a time, so that lines and characters arrive in pieces. */
const inParts = (text: string) => (response: ServerResponse) => {
  const bytes = Buffer.from(text);
  const middle = bytes.indexOf('—') === -1 ? 5 : bytes.indexOf('—') + 1;
  response.write(bytes.subarray(0, middle));
  setImmediate(() => response.end(bytes.subarray(middle)));
};

const ollamaLine = (content: string, rest: object = {}) =>
  `${JSON.stringify({ message: { role: 'assistant', content }, done: false, ...rest })}\n`;
const event = (content: string | null, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\r\n\r\n`;

/** What goes wrong, how the server does it, and what the failure says. */
type Fault = [what: string, answer: (response: ServerResponse) => void, message: string];

const ends = {
  ollama: {
    whole:
      ollamaLine('{"text":') +
      ollamaLine('"hi — you"}') +
      ollamaLine('', { done: true, done_reason: 'stop' }),
    cutOff: ollamaLine('{"te', { done: true, done_reason: 'length' }),
    unfinished: ollamaLine('{"te'),
    error: `${JSON.stringify({ error: 'example-server-text' })}\n`,
  },
  openai: {
    whole: `: a comment\n\n${event('{"text":')}${event('"hi — you"}')}${event(null, 'stop')}data: [DONE]\n\n`,
    cutOff: event('{"te', 'length'),
    unfinished: event('{"te'),
    error: `data: ${JSON.stringify({ error: { message: 'example-server-text' } })}\n\n`,
  },
};

describe.each(['ollama', 'openai'] as const)('the %s provider', (provider) => {
  it('puts a reply together from its pieces, and says as they arrive', async () => {
    const server = await aServer(inParts(ends[provider].whole));
    let heard = 0;
    expect(await ask(provider, server.url, { onText: () => (heard += 1) })).toEqual({
      ok: true,
      value: { kind: 'whole', text: '{"text":"hi — you"}' },
    });
    expect(heard).toBe(3);
    expect(server.seen[0]).toMatchObject({
      method: 'POST',
      authorization: 'Bearer example-client-secret',
    });
  });

  it('says what a reply took, when the server does', async () => {
    const counted = {
      ollama:
        ollamaLine('{}') + ollamaLine('', { done: true, prompt_eval_count: 90, eval_count: 5 }),
      openai: `data: ${JSON.stringify({
        choices: [{ delta: { content: '{}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 5, total_tokens: 95 },
      })}\n\n`,
    };
    const server = await aServer(inParts(counted[provider]));
    expect(await ask(provider, server.url)).toEqual({
      ok: true,
      value: { kind: 'whole', text: '{}', tokens: { input: 90, output: 5 } },
    });
  });

  it('says when the model reached the most it may write', async () => {
    const server = await aServer(inParts(ends[provider].cutOff));
    expect(await ask(provider, server.url)).toEqual({ ok: true, value: { kind: 'cut-off' } });
  });

  it.each<Fault>([
    ['an error in its answer', inParts(ends[provider].error), 'reported an error'],
    ['an answer that ends early', inParts(ends[provider].unfinished), 'before its reply was whole'],
    [
      'a connection that breaks',
      (response: ServerResponse) => {
        response.write(ends[provider].unfinished, () => response.destroy());
      },
      'before its reply was whole',
    ],
    ['something else', inParts('data: example-server-text\n'), 'answer is not what'],
    ...[500, 404, 403, 302].map(
      (status) =>
        [
          `status ${String(status)}`,
          (response: ServerResponse) => {
            response.writeHead(status, { location: 'http://127.0.0.1:9/' });
            response.end('example-server-text');
          },
          `answered ${String(status)}.`,
        ] satisfies Fault,
    ),
  ])('fails for %s, without a word of the server’s', async (_what, answer, message) => {
    const server = await aServer(answer);
    const asked = await ask(provider, server.url);
    const said = asked.ok ? '' : asked.error.message;
    expect(said).toContain(message);
    for (const word of [...secretWords, String(server.port)]) {
      expect(said).not.toContain(word);
    }
    expect(server.seen).toHaveLength(1);
  });

  it('fails when the server is not there, naming the error and not the address', async () => {
    const server = await aServer(() => undefined);
    closers.splice(0).forEach((close) => {
      close();
    });
    expect(await ask(provider, server.url)).toMatchObject({
      error: { message: 'The model server could not be reached (ECONNREFUSED).' },
    });
  });

  it('fails when the server stays silent, before its answer or within it', async () => {
    for (const answer of [
      () => undefined,
      (response: ServerResponse) => response.write(ends[provider].unfinished),
    ]) {
      const server = await aServer(answer);
      expect(await ask(provider, server.url, { silenceMs: 100 })).toMatchObject({
        error: { message: 'The model server sent nothing for 0 seconds.' },
      });
    }
  });

  it('stops at once when it is told to', async () => {
    const stopping = new AbortController();
    const server = await aServer(() => {
      stopping.abort(new Error('Enough.'));
    });
    await expect(ask(provider, server.url, { signal: stopping.signal })).rejects.toThrow('Enough.');
    await expect(ask(provider, server.url, { signal: stopping.signal })).rejects.toThrow('Enough.');
    expect(server.seen).toHaveLength(1);
  });
});

describe('what each server is sent', () => {
  it('sets Ollama’s context, and asks for an error rather than a shortened prompt', async () => {
    const server = await aServer(inParts(ends.ollama.whole));
    await ask('ollama', server.url);
    expect(server.seen[0]).toMatchObject({
      url: '/api/chat',
      body: {
        ...{ model: 'example-model', messages: request.messages, format: request.schema },
        ...{ stream: true, think: false, truncate: false },
        options: { temperature: 0, num_ctx: 16_384, num_predict: 4_096 },
      },
    });
  });

  it('does not trust a reply to a prompt that Ollama may have cut to fit', async () => {
    const counted = (prompt_eval_count: number) =>
      ollamaLine('{}', { done: true, done_reason: 'stop', prompt_eval_count });
    const fits = await aServer(inParts(counted(16_384 - 4_096)));
    expect((await ask('ollama', fits.url)).ok).toBe(true);
    const full = await aServer(inParts(counted(16_384 - 4_095)));
    expect(await ask('ollama', full.url)).toMatchObject({ error: { code: 'ModelFailed' } });
  });

  it('names the schema for an OpenAI-compatible server, under the address it was given', async () => {
    const server = await aServer(inParts(ends.openai.whole));
    await ask('openai', `${server.url}/v1`);
    expect(server.seen[0]).toMatchObject({
      url: '/v1/chat/completions',
      body: {
        ...{ model: 'example-model', messages: request.messages, stream: true, max_tokens: 4_096 },
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'hello', strict: true, schema: request.schema },
        },
      },
    });
  });
});
