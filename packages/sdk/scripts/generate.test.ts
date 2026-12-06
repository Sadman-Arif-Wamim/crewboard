import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSchema, syncGeneratedFile } from './generate.ts';

const aDocument = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'example', version: '0.0.0' },
  paths: {
    '/examples': {
      get: { responses: { 200: { description: 'An example' } } },
    },
  },
});

describe('generateSchema', () => {
  it('generates the paths of the document, under a do-not-edit header', async () => {
    const schema = await generateSchema(aDocument);

    expect(schema.startsWith('// Generated from openapi.json')).toBe(true);
    expect(schema).toContain('"/examples"');
    expect(schema.endsWith(';\n')).toBe(true);
  });

  it('generates the same output every time', async () => {
    expect(await generateSchema(aDocument)).toBe(await generateSchema(aDocument));
  });

  it('refuses a file that holds no document', async () => {
    await expect(generateSchema('null')).rejects.toThrow('does not hold an OpenAPI document');
  });
});

describe('syncGeneratedFile', () => {
  let dir: string;
  let path: URL;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crewboard-sdk-'));
    path = pathToFileURL(join(dir, 'schema.ts'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes a missing file', async () => {
    expect(await syncGeneratedFile({ path, content: 'new\n', check: false })).toBe('written');
    expect(await readFile(path, 'utf8')).toBe('new\n');
  });

  it('reports a file that already holds the content as unchanged', async () => {
    await writeFile(path, 'same\n');
    expect(await syncGeneratedFile({ path, content: 'same\n', check: true })).toBe('unchanged');
  });

  it('reports a stale file in check mode without touching it', async () => {
    await writeFile(path, 'old\n');
    expect(await syncGeneratedFile({ path, content: 'new\n', check: true })).toBe('stale');
    expect(await readFile(path, 'utf8')).toBe('old\n');
  });

  it('reports a missing file in check mode as stale', async () => {
    expect(await syncGeneratedFile({ path, content: 'new\n', check: true })).toBe('stale');
  });
});
