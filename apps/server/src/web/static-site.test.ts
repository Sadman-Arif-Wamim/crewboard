import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { buildPreviewServer } from './preview.ts';

const page = '<!doctype html><title>crewboard</title><div id="root"></div>';
const script = 'console.log("board");';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** A build folder shaped like Vite's output: index.html, hashed assets and a public file. */
async function aBuiltBoard(files: Readonly<Record<string, string>> = {}): Promise<string> {
  const rootDir = await mkdtemp(join(tmpdir(), 'crewboard-web-'));
  cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
  const contents = {
    'index.html': page,
    'assets/index-a1b2c3.js': script,
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    ...files,
  };
  for (const [path, content] of Object.entries(contents)) {
    await mkdir(join(rootDir, path, '..'), { recursive: true });
    await writeFile(join(rootDir, path), content);
  }
  return rootDir;
}

async function aServer(webRoot: string | undefined): Promise<FastifyInstance> {
  const server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000, ...(webRoot === undefined ? {} : { webRoot }) },
    {
      checkDatabase: () => Promise.resolve(),
      auth: unavailableAuthDeps(),
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
  cleanups.push(() => server.close());
  return server;
}

const html = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };

describe('the board in production builds', () => {
  it('serves index.html for the root and for any page path the board routes itself', async () => {
    const server = await aServer(await aBuiltBoard());
    for (const url of ['/', '/board', '/sign-in?redirect=%2Fagents', '/agents']) {
      const response = await server.inject({ method: 'GET', url, headers: html });
      expect(response.statusCode, url).toBe(200);
      expect(response.headers['content-type'], url).toMatch(/^text\/html/);
      expect(response.headers['cache-control'], url).toBe('no-cache');
      expect(response.body, url).toBe(page);
    }
  });

  it('sends the security headers with the page', async () => {
    const server = await aServer(await aBuiltBoard());
    const response = await server.inject({ method: 'GET', url: '/board', headers: html });
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
  });

  it('serves hashed assets as immutable, with the same security headers', async () => {
    const server = await aServer(await aBuiltBoard());
    const response = await server.inject({ method: 'GET', url: '/assets/index-a1b2c3.js' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^(text|application)\/javascript/);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(response.headers['content-security-policy']).toMatch(/^default-src 'self'/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.body).toBe(script);
  });

  it('has files outside assets/ revalidated, since their names carry no hash', async () => {
    const server = await aServer(await aBuiltBoard());
    const response = await server.inject({ method: 'GET', url: '/favicon.svg' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-cache');
  });

  it('answers an unknown API path with a problem, even when a browser asks for HTML', async () => {
    const server = await aServer(await aBuiltBoard());
    for (const url of ['/v1/nothing-here', '/v1']) {
      const response = await server.inject({ method: 'GET', url, headers: html });
      expect(response.statusCode, url).toBe(404);
      expect(response.headers['content-type'], url).toMatch(/^application\/problem\+json/);
    }
  });

  it('answers a missing file with a problem instead of the page', async () => {
    const server = await aServer(await aBuiltBoard());
    const response = await server.inject({ method: 'GET', url: '/assets/missing-0000.js' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  });

  it('keeps the server’s own routes ahead of the page', async () => {
    const server = await aServer(await aBuiltBoard());
    const response = await server.inject({ method: 'GET', url: '/healthz', headers: html });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['content-security-policy']).toBeUndefined();
  });

  it('refuses to start when the folder holds no build', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'crewboard-web-'));
    cleanups.push(() => rm(emptyDir, { recursive: true, force: true }));
    await expect(aServer(emptyDir)).rejects.toThrow(/CREWBOARD_WEB_ROOT has no index\.html/);
  });

  it('serves no page when no build folder is configured', async () => {
    const server = await aServer(undefined);
    const response = await server.inject({ method: 'GET', url: '/', headers: html });
    expect(response.statusCode).toBe(404);
  });
});

describe('the preview server for browser tests', () => {
  it('serves the board with the same headers and fallback, and no API', async () => {
    const server = await buildPreviewServer({ rootDir: await aBuiltBoard(), logLevel: 'silent' });
    cleanups.push(() => server.close());

    const pageResponse = await server.inject({ method: 'GET', url: '/board', headers: html });
    expect(pageResponse.statusCode).toBe(200);
    expect(pageResponse.headers['content-security-policy']).toBe(
      "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    expect(pageResponse.body).toBe(page);

    const asset = await server.inject({ method: 'GET', url: '/assets/index-a1b2c3.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['x-content-type-options']).toBe('nosniff');

    const api = await server.inject({ method: 'GET', url: '/v1/me', headers: html });
    expect(api.statusCode).toBe(404);
    expect(api.headers['content-type']).toMatch(/^application\/problem\+json/);
  });
});
