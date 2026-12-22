import { describe, expect, it } from 'vitest';
import {
  defaultRunnerEngines,
  maxRunnerEngines,
  parseEngineName,
  parseRunnerEngines,
  sameEngines,
} from './engine.ts';

describe('parseEngineName', () => {
  it.each(['a', 'sim', 'alt-sim', 'engine-2', 'a'.repeat(32)])('accepts %s', (name) => {
    expect(parseEngineName(name)).toEqual({ ok: true, value: name });
  });

  it.each(['', '2sim', '-sim', 'Sim', 'alt sim', '/usr/bin/sim', 'sim\n', 'a'.repeat(33)])(
    'refuses %j',
    (name) => {
      expect(parseEngineName(name)).toMatchObject({
        ok: false,
        error: { code: 'InvalidEngineName', message: expect.stringContaining('1 to 32') as string },
      });
    },
  );
});

describe('parseRunnerEngines', () => {
  it('sorts the names and drops repeats', () => {
    expect(parseRunnerEngines(['sim', 'alt-sim', 'sim'])).toEqual({
      ok: true,
      value: ['alt-sim', 'sim'],
    });
  });

  it('accepts a runner none of whose engines work', () => {
    expect(parseRunnerEngines([])).toEqual({ ok: true, value: [] });
  });

  it('refuses a list with an invalid name', () => {
    expect(parseRunnerEngines(['sim', 'Not a name'])).toMatchObject({
      ok: false,
      error: { code: 'InvalidEngineName' },
    });
  });

  it('accepts the most engines a runner may report, and refuses one more', () => {
    const names = Array.from({ length: maxRunnerEngines }, (_, n) => `engine-${String(n)}`);
    expect(parseRunnerEngines(names).ok).toBe(true);
    expect(parseRunnerEngines([...names, 'one-more'])).toMatchObject({
      ok: false,
      error: { message: 'A runner may report at most 32 engines.' },
    });
  });
});

describe('sameEngines', () => {
  const engines = (...names: string[]) => {
    const parsed = parseRunnerEngines(names);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    return parsed.value;
  };

  it('compares by name and number', () => {
    expect(sameEngines(engines('sim'), defaultRunnerEngines)).toBe(true);
    expect(sameEngines(engines('alt-sim'), defaultRunnerEngines)).toBe(false);
    expect(sameEngines(engines('sim', 'zed'), defaultRunnerEngines)).toBe(false);
    expect(sameEngines(defaultRunnerEngines, engines('sim', 'zed'))).toBe(false);
  });
});
