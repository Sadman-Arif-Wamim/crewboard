import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { recordingSchema, type Recording } from './recording.ts';
import { createRecorder, replyOf } from './recorder.ts';
import { createFakeModel } from './server.ts';

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
});

async function addressOf(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  // Safe: a server listening on a TCP port has an AddressInfo.
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

const line = (content: string, reason?: string) =>
  `${JSON.stringify({ message: { content }, done: reason !== undefined, done_reason: reason })}\n`;

/** Stands in for a real Ollama: gives these answers in turn, a number being a bare status. */
function anOllama(answers: readonly (string | number)[], models = ['example-model:7b']) {
  const seen: { body: string; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      if (request.url === '/api/version') {
        response.end('{"version":"0.0.1"}');
      } else if (request.url === '/api/tags') {
        const listed = models.map((name) => ({ name, digest: 'example-digest' }));
        response.end(JSON.stringify({ models: listed }));
      } else {
        const answer = answers[seen.length] ?? 500;
        seen.push({ body, authorization: request.headers.authorization });
        response.writeHead(typeof answer === 'number' ? answer : 200);
        response.end(typeof answer === 'number' ? '' : answer);
      }
    });
  });
  return { server, seen };
}

async function aRecorder(ollama: Server) {
  const saved: Recording[] = [];
  const logged: string[] = [];
  const recorder = createRecorder({
    ...{ upstream: await addressOf(ollama), about: 'An example.', date: '2026-12-23' },
    save: (recording) => {
      saved.push(structuredClone(recording));
      return Promise.resolve();
    },
    log: (text) => logged.push(text),
  });
  return { url: await addressOf(recorder), saved, logged };
}

const id = 'a'.repeat(32);
const bodyOf = (content: string) =>
  JSON.stringify({ model: 'example-model:7b', messages: [{ role: 'user', content }] });
async function ask(url: string, body: string) {
  const headers = { authorization: 'Bearer example-client-secret' };
  const answer = await fetch(`${url}/api/chat`, { method: 'POST', body, headers });
  return { status: answer.status, text: await answer.text() };
}

describe('the recorder', () => {
  it('passes both sides on as they are, and saves what the fake model then plays', async () => {
    const answers = [line('{"files":') + line('[]}', 'stop'), line('no JSON', 'stop')];
    const ollama = anOllama(answers);
    const { url, saved } = await aRecorder(ollama.server);
    const bodies = [bodyOf(`One <file-${id}>\ntwo`), bodyOf(`Three </file-${id}>`)];
    for (const [at, body] of bodies.entries()) {
      expect(await ask(url, body)).toEqual({ status: 200, text: answers[at] });
    }
    // The agent's key stays between the agent and the recorder.
    expect(ollama.seen).toEqual(bodies.map((body) => ({ body, authorization: undefined })));
    expect(saved).toHaveLength(2);
    const recording = recordingSchema.parse(saved[1]);
    expect(recording).toMatchObject({
      origin: {
        ...{ kind: 'recorded', model: 'example-model:7b', digest: 'example-digest' },
        ...{ server: 'ollama 0.0.1', date: '2026-12-23' },
      },
      exchanges: [{ reply: { json: { files: [] } } }, { reply: { text: 'no JSON' } }],
    });
    expect(JSON.stringify(recording)).not.toMatch(/127\.0\.0\.1|example-client-secret/);

    const fake = await addressOf(createFakeModel({ recording, log: () => undefined }));
    const other = 'b'.repeat(32);
    for (const body of bodies) {
      expect((await ask(fake, body.replaceAll(id, other))).status).toBe(200);
    }
    expect(await (await fetch(`${fake}/report`)).json()).toEqual({ left: 0, refused: [] });
  });

  it('stops at an answer it cannot record, but still passes answers on', async () => {
    const good = line('{}', 'stop');
    const { url, saved, logged } = await aRecorder(anOllama([good, 503, good]).server);
    const asked = [];
    for (const content of ['One', 'Two', 'Three']) {
      asked.push((await ask(url, bodyOf(content))).status);
    }
    expect(asked).toEqual([200, 503, 200]);
    expect(saved).toHaveLength(1);
    expect(logged).toEqual(['Recorded exchange 1.', 'Stopped recording: answer 2 was status 503.']);
    expect(await (await fetch(`${url}/report`)).json()).toEqual({ recorded: 1, stopped: true });
  });

  it('saves nothing of a model whose digest Ollama does not give', async () => {
    const { url, saved, logged } = await aRecorder(anOllama([line('{}', 'stop')], []).server);
    expect((await ask(url, bodyOf('One'))).status).toBe(200);
    expect(saved).toEqual([]);
    expect(logged).toEqual(['Stopped recording: Ollama does not list the model.']);
  });

  it('closes the connection when Ollama cannot be reached', async () => {
    const { server } = anOllama([]);
    const { url, logged } = await aRecorder(server);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await expect(ask(url, bodyOf('One'))).rejects.toThrow();
    expect(logged).toEqual(['Ollama could not be reached, or closed the connection.']);
  });
});

describe('replyOf', () => {
  it('keeps the start of a reply that was cut off, and takes no answer that is not whole', () => {
    expect(replyOf(line('{"a"', 'length'))).toEqual({ cut_off: '{"a"' });
    expect(replyOf(line('{"a"'))).toBeUndefined();
    expect(replyOf('<html>')).toBeUndefined();
  });
});
