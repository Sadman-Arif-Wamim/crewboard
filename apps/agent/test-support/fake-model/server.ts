// A model's server that plays one recording, and is strict about it: a request that is not exactly
// the next one recorded is refused with a short diff, and so is one after the last. Tests ask it at
// /report whether everything recorded was asked for, and nothing else.
import { createServer, type Server, type ServerResponse } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { shortDiff } from './diff.ts';
import { createIdNames, readRequest, type Fault, type Recording, type Reply } from './recording.ts';

export interface Report {
  /** How many exchanges of the recording were not asked for. */
  readonly left: number;
  /** Every refusal, in the order they happened. */
  readonly refused: readonly string[];
}

export interface FakeModelOptions {
  readonly recording: Recording;
  /** Goes wrong this way at the first request, instead of answering what is recorded. */
  readonly fault?: Fault | undefined;
  /**
   * Takes every request as it comes and hands it over, to write the recording anew after a prompt
   * was edited. Its replies stay as they are.
   */
  readonly onRequest?: ((at: number, request: unknown) => void) | undefined;
  readonly log: (line: string) => void;
}

/** Sends a reply as the API at `path` streams it. */
async function send(response: ServerResponse, path: string, reply: Reply): Promise<void> {
  if ('fault' in reply) {
    switch (reply.fault) {
      case 'status-500':
        response.writeHead(500).end('{"error":"example-server-text"}');
        return;
      case 'closed':
        response.destroy();
        return;
      case 'silence':
        return;
    }
  }
  const [text, end] =
    'cut_off' in reply
      ? [reply.cut_off, 'length']
      : ['text' in reply ? reply.text : JSON.stringify(reply.json), 'stop'];
  const isOllama = path === '/api/chat';
  response.writeHead(200, {
    'content-type': isOllama ? 'application/x-ndjson' : 'text/event-stream',
  });
  const piece = (content: string, reason?: string) =>
    isOllama
      ? `${JSON.stringify({
          ...{ message: { role: 'assistant', content }, done: reason !== undefined },
          ...(reason === undefined ? {} : { done_reason: reason }),
        })}\n`
      : `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: reason ?? null }] })}\n\n`;
  for (const part of text.match(/[^]{1,40}/gu) ?? []) {
    response.write(piece(part));
    // In pieces, as a model writes.
    await wait(1);
  }
  response.end(piece('', end) + (isOllama ? '' : 'data: [DONE]\n\n'));
}

export function createFakeModel(options: FakeModelOptions): Server {
  const { exchanges } = options.recording;
  const named = createIdNames();
  const refused: string[] = [];
  let next = 0;

  /** Why the request is refused; undefined if it is the one that comes next. */
  function check(method: string, path: string, body: string): string | undefined {
    const exchange = exchanges[next];
    if (exchange === undefined) {
      return `all ${String(exchanges.length)} recorded requests were already made`;
    }
    if (method !== 'POST' || path !== exchange.path) {
      return `expected POST ${exchange.path}, got ${method} ${path}`;
    }
    let request: unknown;
    try {
      request = readRequest(body, named);
    } catch {
      return 'its body is not a request to a model';
    }
    if (options.onRequest !== undefined) {
      options.onRequest(next, request);
      return undefined;
    }
    return shortDiff(exchange.request, request);
  }

  return createServer((request, response) => {
    const { method = '', url = '' } = request;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (method === 'GET' && url === '/report') {
        const report: Report = { left: exchanges.length - next, refused };
        response.end(JSON.stringify(report));
        return;
      }
      const problem = check(method, url, Buffer.concat(chunks).toString('utf8'));
      if (problem !== undefined) {
        const refusal = `Refused request ${String(next + 1)}: ${problem}`;
        refused.push(refusal);
        options.log(refusal);
        response.writeHead(400).end();
        return;
      }
      const reply = exchanges[next]?.reply ?? { fault: 'closed' };
      const fault = next === 0 ? options.fault : undefined;
      next += 1;
      void send(response, url, fault === undefined ? reply : { fault });
    });
  });
}
