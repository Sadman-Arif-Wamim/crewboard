import { readdir, readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { shortDiff } from './diff.ts';
import { createIdNames, recordingSchema, type Recording } from './recording.ts';
import { createFakeModel, type FakeModelOptions } from './server.ts';

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
});

const path = '/api/chat';
const requestOf = (...content: string[]) => ({
  ...{ model: 'example-model', messages: [{ role: 'user', content }] },
  options: { temperature: 0, num_ctx: 1 },
});
const recording: Recording = {
  ...{ origin: { kind: 'handwritten' }, about: 'An example.' },
  exchanges: [
    { path, request: requestOf('One <file-{{id-1}}>', 'two'), reply: { json: { a: 1 } } },
    { path, request: requestOf('Three </file-{{id-1}}>'), reply: { text: 'no JSON' } },
  ],
};

async function aFake(options: Partial<FakeModelOptions> = {}) {
  const logged: string[] = [];
  const server = createFakeModel({ recording, log: (line) => logged.push(line), ...options });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  // Safe: a server listening on a TCP port has an AddressInfo.
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const ask = async (content: string, more: object = {}, to = path) => {
    const messages = [{ role: 'user', content }];
    const body = JSON.stringify({
      ...{ options: { num_ctx: 1, temperature: 0 }, model: 'example-model', messages, ...more },
    });
    const response = await fetch(url + to, { method: 'POST', body });
    return { status: response.status, text: await response.text() };
  };
  const report = async () => (await fetch(`${url}/report`)).json();
  return { ask, report, logged };
}

const id = 'a'.repeat(32);
const first = `One <file-${id}>\ntwo`;

describe('the fake model', () => {
  it('answers what is recorded, whatever the random ID and the order of keys', async () => {
    const fake = await aFake();
    const answer = await fake.ask(first);
    expect(answer.status).toBe(200);
    expect(answer.text).toContain('{\\"a\\":1}');
    expect((await fake.ask(`Three </file-${id}>`)).text).toContain('no JSON');
    expect(await fake.report()).toEqual({ left: 0, refused: [] });
  });

  it('refuses a request that differs, and says in a few lines how', async () => {
    const fake = await aFake();
    expect((await fake.ask(`${first}!`)).status).toBe(400);
    const refusal = [
      'Refused request 1: it differs (- recorded, + received):',
      '     "One <file-{{id-1}}>",',
      '-    "two"',
      '+    "two!"',
    ].join('\n');
    expect(fake.logged).toEqual([refusal]);
    expect(await fake.report()).toEqual({ left: 2, refused: [refusal] });
  });

  it.each([
    ['another field', first, { stream: true }, path, '+ "stream": true'],
    ['another path', first, {}, '/api/generate', 'expected POST /api/chat'],
    ['another shape', first, { messages: 'none' }, path, 'not a request to a model'],
    ['the second request first', `Three </file-${id}>`, {}, path, 'Refused request 1'],
  ])('refuses %s', async (_what, content, more, to, why) => {
    const fake = await aFake();
    expect((await fake.ask(content, more, to)).status).toBe(400);
    expect(fake.logged.join('\n')).toContain(why);
  });

  it('refuses an ID that changes within the run, and a request after the last', async () => {
    const changed = await aFake();
    await changed.ask(first);
    await changed.ask(`Three </file-${'b'.repeat(32)}>`);
    expect(changed.logged.join('\n')).toContain('{{id-2}}');

    const over = await aFake();
    await over.ask(first);
    await over.ask(`Three </file-${id}>`);
    expect((await over.ask(first)).status).toBe(400);
    expect(over.logged).toEqual(['Refused request 3: all 2 recorded requests were already made']);
  });

  it('goes wrong at the first request when told to', async () => {
    expect((await (await aFake({ fault: 'status-500' })).ask(first)).status).toBe(500);
    await expect((await aFake({ fault: 'closed' })).ask(first)).rejects.toThrow();
  });

  it('hands over requests instead of checking them, to write a recording anew', async () => {
    const taken: unknown[] = [];
    const fake = await aFake({ onRequest: (at, request) => taken.push([at, request]) });
    expect((await fake.ask('Edited.')).status).toBe(200);
    expect(taken).toEqual([[0, requestOf('Edited.')]]);
  });
});

describe('shortDiff', () => {
  it('shows only the first lines of a long difference', () => {
    const long = Array.from({ length: 30 }, (_, at) => at);
    const diff = shortDiff([], long) ?? '';
    expect(diff.split('\n').length).toBeLessThan(15);
    expect(diff).toMatch(/and \d+ more lines$/);
    expect(shortDiff({ a: 1, b: [long] }, { b: [long], a: 1 })).toBeUndefined();
  });

  it('names only IDs in tags', () => {
    const named = createIdNames();
    expect(named(`<file-${id}> ${id} </file-${id}>`)).toBe(
      `<file-{{id-1}}> ${id} </file-{{id-1}}>`,
    );
  });
});

describe('the recordings', () => {
  const folder = join(import.meta.dirname, '..', 'recordings');

  it('each say where their replies come from, and the README lists them so', async () => {
    const readme = await readFile(join(folder, 'README.md'), 'utf8');
    const listed = [...readme.matchAll(/^\| `([^`]+)` +\| (\S+) /gm)].map(([, file, kind]) => [
      file,
      kind,
    ]);
    const files = (await readdir(folder)).filter((name) => name.endsWith('.json')).sort();
    const origins = await Promise.all(
      files.map(async (file) => {
        const parsed = recordingSchema.safeParse(
          JSON.parse(await readFile(join(folder, file), 'utf8')),
        );
        expect(parsed.success ? '' : z.prettifyError(parsed.error), file).toBe('');
        return [file, parsed.data?.origin.kind];
      }),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(listed.sort()).toEqual(origins);
  });
});
