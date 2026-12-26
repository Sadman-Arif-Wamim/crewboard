import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { simulatedEngine } from '@crewboard/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkEngine,
  createEngineSet,
  parseRunnerFile,
  readRunnerFile,
  type ConfiguredEngine,
  type StartableEngine,
} from './engines.ts';
import { findProgram } from './find-program.ts';

/** Stands for a secret typed where it does not belong: no message may repeat it. */
const misplaced = 'example-client-secret';

const fileOf = (...engines: readonly object[]) => JSON.stringify({ engines });
/** The machine an engine is looked for on, with these variables. */
const on = (host: Readonly<Record<string, string | undefined>>) => ({
  locate: (program: string) => findProgram(program, host['PATH']),
});
const altSim = { name: 'alt-sim', command: [process.execPath, '--acp'] };

function engineOf(entry: object): ConfiguredEngine {
  const parsed = parseRunnerFile(fileOf(entry));
  const [engine] = parsed.ok ? parsed.value.engines : [];
  if (engine === undefined) {
    throw new Error('Expected one valid engine.');
  }
  return engine;
}

describe('parseRunnerFile', () => {
  it('reads each engine’s name, command and variables', () => {
    expect(
      parseRunnerFile(fileOf(altSim, { name: 'other', command: ['agent'], pass_env: ['A_KEY'] })),
    ).toEqual({
      ok: true,
      value: {
        engines: [
          {
            ...{ name: 'alt-sim', command: [process.execPath, '--acp'] },
            ...{ passEnv: [], setEnv: {}, allowHosts: [] },
          },
          {
            ...{ name: 'other', command: ['agent'] },
            ...{ passEnv: ['A_KEY'], setEnv: {}, allowHosts: [] },
          },
        ],
        setup: { allowHosts: [] },
      },
    });
  });

  it('reads the registries setup may reach, by the same rules', () => {
    const file = (allow_hosts: readonly string[]) => JSON.stringify({ setup: { allow_hosts } });
    expect(parseRunnerFile(file(['Registry.example.com:443']))).toEqual({
      ok: true,
      value: { engines: [], setup: { allowHosts: ['registry.example.com:443'] } },
    });
    const wrong = parseRunnerFile(file(['registry.example.com:443', misplaced]));
    expect(wrong.ok ? '' : wrong.error.message).toContain('setup.allow_hosts.1');
    expect(JSON.stringify(wrong)).not.toContain(misplaced);
    expect(parseRunnerFile('{ "setup": { "allowed": [] } }').ok).toBe(false);
  });

  it('reads the addresses an engine may reach, in lower case, and refuses anything else', () => {
    const allow_hosts = ['API.example.com:443', '10.0.0.7:11434'];
    expect(engineOf({ ...altSim, allow_hosts }).allowHosts).toEqual([
      'api.example.com:443',
      '10.0.0.7:11434',
    ]);
    for (const address of [
      'api.example.com',
      'https://api.example.com:443',
      '*.example.com:443',
      'api.example.com:0',
      'api.example.com:65536',
      'user@api.example.com:443',
      '',
    ]) {
      const parsed = parseRunnerFile(fileOf({ ...altSim, allow_hosts: [address] }));
      expect(parsed.ok ? '' : parsed.error.message, address).toContain('engines.0.allow_hosts.0');
    }
  });

  it('gives an engine in the sandbox none of this machine’s own variables', async () => {
    const engine = engineOf({ ...altSim, pass_env: ['EXAMPLE_KEY'] });
    const host = { PATH: '/usr/bin', HOME: '/example/home', EXAMPLE_KEY: 'example-value' };
    const place = { ...on(host), baseEnvironment: [] };
    const checked = await checkEngine(engine, host, { warn: () => undefined }, place);
    expect(checked?.env).toEqual({ EXAMPLE_KEY: 'example-value' });
  });

  it('reads an engine’s plain settings', () => {
    const set_env = { MODEL_NAME: 'example-model:7b', MODEL_URL: 'http://ollama:11434', EMPTY: '' };
    expect(engineOf({ ...altSim, set_env }).setEnv).toEqual(set_env);
  });

  it.each([
    ['a name that is not one', { [`KEY=${misplaced}`]: 'x' }, 'not a variable name'],
    ['the runner’s own variable', { Crewboard_Runner_X: misplaced }, 'never gets those'],
    ['a name that is in pass_env too', { EXAMPLE_KEY: misplaced }, 'also in pass_env'],
    ['a NUL', { MODEL_NAME: `${misplaced}\0` }, 'no variable can'],
    ['a value shaped like a key', { KEY: `sk-${misplaced}-0123456789` }, 'secrets file'],
    ['an address with a password', { URL: `https://me:${misplaced}@example.com` }, 'secrets file'],
    ['a value that is not text', { [misplaced]: 5 }, 'of the wrong type'],
  ])('refuses %s in plain settings, saying where and never what', (_what, wrong, why) => {
    const set_env = { FINE: 'yes', ...wrong };
    const parsed = parseRunnerFile(fileOf({ ...altSim, pass_env: ['EXAMPLE_KEY'], set_env }));
    const message = parsed.ok ? '' : parsed.error.message;
    expect(message).toContain('engines.0.set_env');
    expect(message).toContain(why);
    if (!message.includes('wrong type')) {
      expect(message).toContain('entry 2');
    }
    expect(message).not.toContain(misplaced);
  });

  it('accepts a file that lists none', () => {
    const nothing = { ok: true, value: { engines: [], setup: { allowHosts: [] } } };
    expect(parseRunnerFile(fileOf())).toEqual(nothing);
    expect(parseRunnerFile('{}')).toEqual(nothing);
  });

  it.each([
    ['text that is not JSON', `{"engines": ${misplaced}`, 'not valid JSON'],
    ['engines that are no list', '{"engines": {}}', 'engines is missing'],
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
    const parsed = parseRunnerFile(text);
    const message = parsed.ok ? '' : parsed.error.message;
    expect(message).toContain(where);
    expect(message).not.toContain(misplaced);
  });

  it('refuses more engines than a runner may report beside the simulated one', () => {
    const many = (count: number) =>
      fileOf(...Array.from({ length: count }, (_, n) => ({ ...altSim, name: `e${String(n)}` })));
    expect(parseRunnerFile(many(31)).ok).toBe(true);
    expect(parseRunnerFile(many(32)).ok).toBe(false);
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
    expect(await readRunnerFile(path)).toMatchObject({
      ok: true,
      value: { engines: [{ name: 'alt-sim' }] },
    });
    expect(await readRunnerFile(undefined)).toMatchObject({ ok: true, value: { engines: [] } });
    expect(await readRunnerFile(join(folder, 'missing.json'))).toMatchObject({
      ok: false,
      error: { message: 'The file cannot be read (ENOENT).' },
    });
  });

  it('gives an engine its variables alone, and keeps its command and values as secrets', async () => {
    const engine = engineOf({ ...altSim, pass_env: ['EXAMPLE_KEY'] });
    const host = { EXAMPLE_KEY: 'example-value', OTHER_KEY: 'other-value' };
    expect(await checkEngine(engine, host, log, on(host))).toEqual({
      name: 'alt-sim',
      command: [process.execPath, '--acp'],
      env: { EXAMPLE_KEY: 'example-value' },
      builtIn: false,
      secrets: [process.execPath, '--acp', 'example-value'],
      keys: [{ variable: 'EXAMPLE_KEY', value: 'example-value' }],
      allowHosts: [],
    });
    expect(logged).toEqual([]);
  });

  it('gives an engine its plain settings, and counts none of them as a secret or a key', async () => {
    const set_env = { MODEL_NAME: 'example-plain-value' };
    const engine = engineOf({ ...altSim, pass_env: ['EXAMPLE_KEY'], set_env });
    const host = { EXAMPLE_KEY: 'example-value', MODEL_NAME: 'the host’s own' };
    const checked = await checkEngine(engine, host, log, { ...on(host), baseEnvironment: [] });
    expect(checked?.env).toEqual({
      EXAMPLE_KEY: 'example-value',
      MODEL_NAME: 'example-plain-value',
    });
    expect(checked?.keys.map(({ variable }) => variable)).toEqual(['EXAMPLE_KEY']);
    expect(checked?.secrets).toContain('example-value');
    expect(checked?.secrets).not.toContain('example-plain-value');
    expect(logged).toEqual([]);
  });

  it('gives an engine the secrets its pass_env names, and no other engine or value', async () => {
    const secrets = new Map([
      ['EXAMPLE_KEY', 'example-file-value'],
      ['LANG', 'example-other-value'],
    ]);
    const place = { ...on({}), baseEnvironment: ['LANG'] };
    const engine = engineOf({ ...altSim, pass_env: ['EXAMPLE_KEY'] });
    const given = await checkEngine(engine, {}, log, place, secrets);
    expect(given).toMatchObject({
      env: { EXAMPLE_KEY: 'example-file-value' },
      keys: [{ variable: 'EXAMPLE_KEY', value: 'example-file-value' }],
      secrets: expect.arrayContaining(['example-file-value']) as unknown,
    });
    const other = await checkEngine(engineOf(altSim), {}, log, place, secrets);
    expect(other).toMatchObject({ env: {}, keys: [] });
    // The search finds a value where there is one.
    expect(JSON.stringify(given)).toContain('example-file-value');
    expect(JSON.stringify(given)).not.toContain('example-other-value');
    expect(JSON.stringify(other)).not.toContain('example-');
  });

  it('leaves out an engine whose variable is unset or empty, naming it and no value', async () => {
    const engine = engineOf({ ...altSim, pass_env: ['SET_KEY', 'EMPTY_KEY', 'UNSET_KEY'] });
    const host = { SET_KEY: misplaced, EMPTY_KEY: '' };
    expect(await checkEngine(engine, host, log, on(host))).toBeUndefined();
    expect(logged).toMatchObject([
      { details: { engine: 'alt-sim', variables: ['EMPTY_KEY', 'UNSET_KEY'] } },
    ]);
    expect(JSON.stringify(logged)).not.toContain(misplaced);
  });

  it('leaves out an engine whose program is missing, or is a folder', async () => {
    for (const program of [join(folder, 'no-such-agent'), folder, 'no-such-agent']) {
      const engine = engineOf({ ...altSim, command: [program] });
      expect(await checkEngine(engine, {}, log, on({ PATH: folder }))).toBeUndefined();
    }
    expect(logged).toHaveLength(3);
    expect(logged[0]?.message).toContain('its program is not where engines run');
  });

  it('finds a bare name in PATH’s absolute folders only, and starts that very file', async () => {
    const file = join(folder, process.platform === 'win32' ? 'example-agent.exe' : 'example-agent');
    await writeFile(file, '');
    await chmod(file, 0o755);
    await mkdir(join(folder, 'empty'));
    const engine = engineOf({ ...altSim, command: ['example-agent', '--acp'] });
    const path = ['.', join(folder, 'empty'), folder].join(delimiter);
    expect((await checkEngine(engine, {}, log, on({ PATH: path })))?.command).toEqual([
      file,
      '--acp',
    ]);
    expect(await checkEngine(engine, {}, log, on({ PATH: '.' }))).toBeUndefined();
  });
});

describe('createEngineSet', () => {
  const startable = (entry: ConfiguredEngine): StartableEngine => ({
    ...{ name: entry.name, command: entry.command, env: {}, builtIn: false, secrets: [] },
    ...{ keys: [], allowHosts: [] },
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
