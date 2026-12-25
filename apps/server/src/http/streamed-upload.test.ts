import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerErrorHandling } from './error-handler.ts';
import { acceptUploads } from './streamed-upload.ts';

const contentType = 'application/x-example';
let folder: string;
let app: FastifyInstance;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-upload-'));
  app = fastify();
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  const tooLarge = { code: 'ImportTooLarge', detail: 'Example: too large.' } as const;
  const uploadOf = acceptUploads(app, {
    ...{ contentType, tooLarge, maxBytes: 10, stallMs: 100 },
    folderOf: () => folder,
  });
  app.post('/files', async (request) => {
    const upload = uploadOf(request);
    const text = upload === undefined ? undefined : await readFile(upload.path, 'utf8');
    return { body: request.body, bytes: upload?.bytes, text };
  });
});

afterEach(async () => {
  await app.close();
  await rm(folder, { recursive: true, force: true });
});

const post = (payload: string) =>
  app.inject({ method: 'POST', url: '/files', headers: { 'content-type': contentType }, payload });

describe('acceptUploads', () => {
  it('saves the body while the route runs, then removes it', async () => {
    const response = await post('example');
    expect(response.json()).toEqual({
      body: 'sha256=50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c;bytes=7',
      bytes: 7,
      text: 'example',
    });
    await expect.poll(() => readdir(folder)).toEqual([]);
  });

  it('refuses a body over the limit with its problem code, keeping nothing', async () => {
    const response = await post('01234567890');
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ code: 'ImportTooLarge' });
    expect(await readdir(folder)).toEqual([]);
  });

  it('gives up on a body that stops arriving, keeping nothing', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 });
    // Safe: a listening TCP server's address is an AddressInfo.
    const { port } = app.server.address() as AddressInfo;
    const sending = httpRequest({
      ...{ host: '127.0.0.1', port, method: 'POST', path: '/files' },
      headers: { 'content-type': contentType, 'content-length': '7' },
    });
    const ended = new Promise((resolve) => {
      sending.once('error', resolve);
      sending.once('response', resolve);
    });
    sending.write('exa');
    await expect.poll(() => readdir(folder)).toHaveLength(1);
    await ended;
    await expect.poll(() => readdir(folder)).toEqual([]);
    expect(existsSync(folder)).toBe(true);
    sending.destroy();
  });
});
