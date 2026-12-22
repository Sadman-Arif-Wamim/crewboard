import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { simulatedEngine } from '@crewboard/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkEngine,
  createEngineSet,
  parseEngineFile,
  readEngineFile,
  type ConfiguredEngine,
  type StartableEngine,
} from './engines.ts';

/** Stands for a secret typed where it does not belong: no message may repeat it. */
const misplaced = 'example-client-secret';

const fileOf = (...engines: readonly object[]) => JSON.stringify({ engines });
const altSim = { name: 'alt-sim', command: [process.execPath, '--acp'] };

function engineOf(entry: object): ConfiguredEngine {
  const parsed = parseEngineFile(fileOf(entry));
  const [engine] = parsed.ok ? parsed.value : [];
  if (engine === undefined) {
    throw new Error('Expected one valid engine.');
  }
  return engine;
}

describe('parseEngineFile', () => {
  it('reads each engine’s name, command and variables', () => {
    expect(
      parseEngineFile(fileOf(altSim, { name: 'other', command: ['agent'], pass_env: ['A_KEY'] })),
    ).toEqual({
      ok: true,
      value: [
        { name: 'alt-sim', command: [process.execPath, '--acp'], passEnv: [] },
        { name: 'other', command: ['agent'], passEnv: ['A_KEY'] },
      ],
    });
  });

  it('accepts a file that lists none', () => {
    expect(parseEngineFile(fileOf())).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['text that is not JSON', `{"engines": ${misplaced}`, 'not valid JSON'],
    ['no engines', '{}', 'engines is missing'],
    ['an unknown field', fileOf({ ...altSim, env: { KEY: misplaced } }), 'not known'],
    ['a command that is text', fileOf({ ...altSim, command: misplaced }), 'engines.0.command'],
    ['an empty command', fileOf({ ...altSim, command: [] }), 'engines.0.command'],
    ['a name that is not one', fileOf({ ...altSim, name: 'Alt Sim' }), 'engines.0.name'],
    ['the simulated agent’s name', fileOf({ ...altSim, name: 'sim' }), 'built-in'],
    ['a name twice', fileOf(altSim, altSim), 'listed twice'],
    [
      'a program relative to the workspace',
      fileOf({ ...altSim, command: [`./${misplaced}`] }),
      'absolute path',
    ],
    [
      'a value for a variable’s name',
      fileOf({ ...altSim, pass_env: [`KEY=${misplaced}`] }),
      'engines.0.pass_env.0',
    ],
    [
      'the runner’s own variable',
      fileOf({ ...altSim, pass_env: ['crewboard_runner_x'] }),
      'never gets those',
    ],
  ])('refuses %s, saying where and never what', (_what, text, where) => {
    const parsed = parseEngineFile(text);
    const message = parsed.ok ? '' : parsed.error.message;
    expect(message).toContain(where);
    expect(message).not.toContain(misplaced);
  });

  it('refuses more engines than a runner may report beside the simulated one', () => {
    const many = (count: number) =>
      fileOf(...Array.from({ length: count }, (_, n) => ({ ...altSim, name: `e${String(n)}` })));
    expect(parseEngineFile(many(31)).ok).toBe(true);
    expect(parseEngineFile(many(32)).ok).toBe(false);
  });
});

describe('with files on disk', () => {
  let folder: string;
  let logged: { readonly details: unknown; readonly message: string }[];
  const log = {
    warn: (details: unknown, message: string) => {
      logged.push({ details, message });
    },
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'crewboard-engines-'));
    logged = [];
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('reads the configured file, none without one, and refuses one that is missing', async () => {
    const path = join(folder, 'runner.json');
    await writeFile(path, fileOf(altSim));
    expect(await readEngineFile(path)).toMatchObject({ ok: true, value: [{ name: 'alt-sim' }] });
    expect(await readEngineFile(undefined)).toEqual({ ok: true, value: [] });
    expect(await readEngineFile(join(folder, 'missing.json'))).toMatchObject({
      ok: false,
      error: { message: 'The file cannot be read (ENOENT).' },
    });
  });

  it('gives an engine its variables alone, and keeps its command and values as secrets', async () => {
    const engine = engineOf({ ...altSim, pass_env: ['EXAMPLE_KEY'] });
    const host = { EXAMPLE_KEY: 'example-value', OTHER_KEY: 'other-value' };
    expect(await checkEngine(engine, host, log)).toEqual({
      name: 'alt-sim',
      command: [process.execPath, '--acp'],
      env: { EXAMPLE_KEY: 'example-value' },
      builtIn: false,
      secrets: [process.execPath, '--acp', 'example-value'],
    });
    expect(logged).toEqual([]);
  });

  it('leaves out an engine whose variable is unset or empty, naming it and no value', async () => {
    const engine = engineOf({ ...altSim, pass_env: ['SET_KEY', 'EMPTY_KEY', 'UNSET_KEY'] });
    const host = { SET_KEY: misplaced, EMPTY_KEY: '' };
    expect(await checkEngine(engine, host, log)).toBeUndefined();
    expect(logged).toMatchObject([
      { details: { engine: 'alt-sim', variables: ['EMPTY_KEY', 'UNSET_KEY'] } },
    ]);
    expect(JSON.stringify(logged)).not.toContain(misplaced);
  });

  it('leaves out an engine whose program is missing, or is a folder', async () => {
    for (const program of [join(folder, 'no-such-agent'), folder, 'no-such-agent']) {
      const engine = engineOf({ ...altSim, command: [program] });
      expect(await checkEngine(engine, { PATH: folder }, log)).toBeUndefined();
    }
    expect(logged).toHaveLength(3);
    expect(logged[0]?.message).toContain('its program is not on this machine');
  });

  it('finds a bare name in PATH’s absolute folders only, and starts that very file', async () => {
    const file = join(folder, process.platform === 'win32' ? 'example-agent.exe' : 'example-agent');
    await writeFile(file, '');
    await chmod(file, 0o755);
    await mkdir(join(folder, 'empty'));
    const engine = engineOf({ ...altSim, command: ['example-agent', '--acp'] });
    const path = ['.', join(folder, 'empty'), folder].join(delimiter);
    expect((await checkEngine(engine, { PATH: path }, log))?.command).toEqual([file, '--acp']);
    expect(await checkEngine(engine, { PATH: '.' }, log)).toBeUndefined();
  });
});

describe('createEngineSet', () => {
  const startable = (entry: ConfiguredEngine): StartableEngine => ({
    ...{ name: entry.name, command: entry.command, env: {}, builtIn: false, secrets: [] },
  });

  it('offers its engines by name until one is dropped, for good', () => {
    const alt = startable(engineOf(altSim));
    const set = createEngineSet([{ ...alt, name: simulatedEngine }, alt]);
    expect(set.names()).toEqual(['alt-sim', 'sim']);
    expect(set.find('alt-sim')).toBe(alt);
    expect(set.find('other')).toBeUndefined();
    set.drop(alt.name);
    expect(set.names()).toEqual(['sim']);
    expect(set.find('alt-sim')).toBeUndefined();
    set.drop(simulatedEngine);
    expect(set.names()).toEqual([]);
  });
});
