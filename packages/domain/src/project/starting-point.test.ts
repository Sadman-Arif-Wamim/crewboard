import { describe, expect, it } from 'vitest';
import { importedOrigin, parseStartingPoint, seedNames, seedOf, seeds } from './starting-point.ts';

describe('parseStartingPoint', () => {
  it('starts empty when no seed is named', () => {
    expect(parseStartingPoint(undefined)).toEqual({ ok: true, value: { kind: 'empty' } });
  });

  it.each(seedNames)('starts from the shipped seed %s', (seed) => {
    expect(parseStartingPoint(seed)).toEqual({ ok: true, value: { kind: 'seed', seed } });
  });

  it.each([
    ['an unknown name', 'rails-starter'],
    ['the empty string', ''],
    ['another case', 'Node-Starter'],
    ['surrounding spaces', ' node-starter '],
    ['a path', '../node-starter'],
    ['an inherited property name', 'constructor'],
  ])('refuses %s', (_name, seed) => {
    expect(parseStartingPoint(seed)).toEqual({
      ok: false,
      error: {
        code: 'UnknownSeed',
        message: `There is no seed named ${JSON.stringify(seed)}. Choose one of: node-starter.`,
      },
    });
  });
});

describe('seedOf', () => {
  it('names the seed of a seeded starting point, and none of an empty one', () => {
    expect(seedOf({ kind: 'seed', seed: 'node-starter' })).toBe('node-starter');
    expect(seedOf({ kind: 'empty' })).toBeUndefined();
    expect(seedOf(importedOrigin)).toBeUndefined();
  });
});

describe('seedNames', () => {
  // The database refuses any other seed name, so a new seed fits it without a migration.
  it.each(seedNames)('%s fits the pattern the database checks', (seed) => {
    expect(seed).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
  });
});

describe('seeds', () => {
  it('describes every shipped seed once, in the order of seedNames', () => {
    expect(seeds.map((seed) => seed.name)).toEqual([...seedNames]);
  });

  it('gives the node starter its title and one line on what it holds', () => {
    expect(seeds).toContainEqual({
      name: 'node-starter',
      title: 'Node.js starter',
      description: 'A small Node.js project with tests and no dependencies.',
    });
  });

  it.each(seeds)('gives $name a title and a description of one short line', (seed) => {
    expect(seed.title.length).toBeGreaterThan(0);
    expect(seed.description).toMatch(/^[^\n]{1,100}$/);
  });
});
