// Records a run with a real model (ADR 0048): stands between the agent and an Ollama, passes every
// request on and every answer back as it arrives, and writes both into a recording that the fake
// model can play. It keeps the model's name and digest, Ollama's version and the date, and neither
// headers nor the address.
import {
  createServer,
  request as send,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { z } from 'zod';
import { createIdNames, readRequest, type Recording, type Reply } from './recording.ts';

export interface RecorderOptions {
  /** Where the real Ollama is, over plain HTTP. */
  readonly upstream: string;
  readonly about: string;
  /** Today, as `2026-12-23`. */
  readonly date: string;
  /** Called after each exchange with all of them so far. */
  readonly save: (recording: Recording) => Promise<void>;
  readonly log: (line: string) => void;
}

/** Ollama answers these two from memory; a model's own answer has no time limit here. */
const lookupTimeoutMs = 10_000;
const versionSchema = z.object({ version: z.string() });
const tagsSchema = z.object({
  models: z.array(z.object({ name: z.string(), digest: z.string() })),
});
const lineSchema = z.object({
  message: z.object({ content: z.string().default('') }).optional(),
  done: z.boolean().default(false),
  done_reason: z.string().optional(),
});

/** The reply that an answer's lines hold; undefined if the answer is not whole. */
export function replyOf(answer: string): Reply | undefined {
  let text = '';
  for (const line of answer.split('\n').filter((part) => part.trim() !== '')) {
    let parsed;
    try {
      parsed = lineSchema.parse(JSON.parse(line));
    } catch {
      return undefined;
    }
    text += parsed.message?.content ?? '';
    if (parsed.done) {
      if (parsed.done_reason === 'length') {
        return { cut_off: text };
      }
      try {
        // Easier to read in the file, and the agent takes it the same way.
        return { json: JSON.parse(text) as unknown };
      } catch {
        return { text };
      }
    }
  }
  return undefined;
}

export function createRecorder(options: RecorderOptions): Server {
  const { upstream, log } = options;
  const named = createIdNames();
  const exchanges: Recording['exchanges'] = [];
  let origin: Recording['origin'] | undefined;
  /** Set when an exchange could not be recorded: what came after would not follow on from it. */
  let stopped = false;
  let saving = Promise.resolve();

  async function lookUp(path: string): Promise<unknown> {
    const answer = await fetch(upstream + path, { signal: AbortSignal.timeout(lookupTimeoutMs) });
    return answer.json();
  }

  async function originOf(model: string): Promise<Recording['origin']> {
    const { version } = versionSchema.parse(await lookUp('/api/version'));
    const { models } = tagsSchema.parse(await lookUp('/api/tags'));
    const found = models.find(({ name }) => name === model || name === `${model}:latest`);
    if (found === undefined) {
      throw new Error('Ollama does not list the model.');
    }
    const server = `ollama ${version}`;
    return { kind: 'recorded', model, digest: found.digest, server, date: options.date };
  }

  async function record(path: string, body: string, status: number, answer: string) {
    if (stopped) {
      return;
    }
    const reply = status === 200 ? replyOf(answer) : undefined;
    if (reply === undefined) {
      stopped = true;
      log(
        `Stopped recording: answer ${String(exchanges.length + 1)} was ${status === 200 ? 'not whole' : `status ${String(status)}`}.`,
      );
      return;
    }
    const request = readRequest(body, named);
    origin ??= await originOf(z.object({ model: z.string() }).parse(JSON.parse(body)).model);
    exchanges.push({ path, request, reply });
    await options.save({ origin, about: options.about, exchanges });
    log(`Recorded exchange ${String(exchanges.length)}.`);
  }

  function pass(request: IncomingMessage, response: ServerResponse, body: string) {
    const path = request.url ?? '';
    const onward = send(upstream + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    // The agent gave up: the model need not go on.
    response.on('close', () => onward.destroy());
    onward.on('error', () => {
      if (!response.headersSent) {
        log('Ollama could not be reached, or closed the connection.');
      }
      response.destroy();
    });
    onward.on('response', (answer) => {
      const status = answer.statusCode ?? 502;
      const chunks: Buffer[] = [];
      response.writeHead(status, {
        'content-type': answer.headers['content-type'] ?? 'application/x-ndjson',
      });
      answer.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        response.write(chunk);
      });
      answer.on('close', () => {
        const whole = Buffer.concat(chunks).toString('utf8');
        saving = saving
          .then(() => record(path, body, status, whole))
          .catch((error: unknown) => {
            stopped = true;
            log(`Stopped recording: ${error instanceof Error ? error.message : 'unknown error'}`);
          })
          // Only now, so that what the agent has an answer to is in the file.
          .finally(() => response.end());
      });
    });
    onward.end(body);
  }

  return createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/report') {
      response.end(JSON.stringify({ recorded: exchanges.length, stopped }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/api/chat') {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      pass(request, response, Buffer.concat(chunks).toString('utf8'));
    });
  });
}
