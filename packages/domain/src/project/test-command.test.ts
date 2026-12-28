import { describe, expect, it } from 'vitest';
import {
  findInstallTool,
  findTestCommand,
  installCommands,
  testCommandFileOf,
  testCommandFiles,
  testCommands,
  testTools,
} from './test-command.ts';

const marker = 'example-marker-in-a-script';

/** The files at a project's top, each with its text. */
const found = (files: Readonly<Record<string, string>>) =>
  findTestCommand({
    names: new Set(Object.keys(files).map((name) => testCommandFileOf(name) ?? name)),
    texts: new Map(Object.entries(files)),
  });

const aPackage = (test: unknown, more: object = {}) =>
  JSON.stringify({ name: 'example', scripts: { build: 'x', test }, ...more });

describe('findTestCommand', () => {
  it.each([
    [{}, 'npm'],
    [{ 'package-lock.json': '' }, 'npm'],
    [{ 'npm-shrinkwrap.json': '' }, 'npm'],
    [{ 'pnpm-lock.yaml': '' }, 'pnpm'],
    [{ 'yarn.lock': '' }, 'yarn'],
    [{ 'bun.lock': '' }, 'bun'],
    [{ 'bun.lockb': '' }, 'bun'],
  ] as const)('tells the package manager of a test script by the lockfile: %j', (lock, tool) => {
    const file = 'package.json';
    expect(found({ [file]: aPackage(marker), ...lock })).toEqual({ tool, file });
  });

  it('goes by packageManager before the lockfile, and ignores one it does not know', () => {
    const files = { 'package-lock.json': '' };
    const at = (packageManager: unknown) =>
      found({ ...files, 'package.json': aPackage(marker, { packageManager }) })?.tool;
    expect(at('pnpm@10.34.9')).toBe('pnpm');
    expect(at('example@1.0.0')).toBe('npm');
    expect(at(7)).toBe('npm');
  });

  it.each([
    ['npm’s placeholder', aPackage('echo "Error: no test specified" && exit 1')],
    ['an empty script', aPackage('  ')],
    ['a script that is no text', aPackage(['node', '--test'])],
    ['no scripts', '{"name":"example"}'],
    ['scripts that are no object', '{"scripts":["test"]}'],
    ['a file that is not JSON', '{"scripts":'],
    ['a file that is no object', 'null'],
  ])('finds none in a package.json with %s', (_what, text) => {
    expect(found({ 'package.json': text })).toBeUndefined();
    expect(found({ 'package.json': text, 'go.mod': '' })?.tool).toBe('go');
  });

  it.each(['test:', 'test: build', 'lint test :', 'test::', 'all:\n\tx\ntest check: all'])(
    'finds a Makefile’s target: %j',
    (text) => {
      expect(found({ Makefile: text })).toEqual({ tool: 'make', file: 'Makefile' });
    },
  );

  it.each([
    'test := x',
    'test ::= x',
    'test = x:y',
    'test',
    'tests:',
    'unit-test:',
    '\ttest: x',
    '# test:',
    'a: test',
  ])('takes this for no target of a Makefile: %j', (text) => {
    expect(found({ Makefile: text })).toBeUndefined();
  });

  it('reads a hostile Makefile before the test times out', () => {
    expect(found({ Makefile: 'test '.repeat(200_000) })).toBeUndefined();
  });

  it.each([
    ['cargo', 'Cargo.toml', ''],
    ['go', 'go.mod', ''],
    ['pytest', 'pytest.ini', ''],
    ['pytest', 'pyproject.toml', '[project]\n[tool.pytest.ini_options]'],
    ['pytest', 'setup.cfg', '[metadata]\n[tool:pytest]'],
    ['pytest', 'tox.ini', '[pytest]'],
    ['maven', 'pom.xml', ''],
    ['gradle', 'gradlew', ''],
    ['composer', 'composer.json', '{"scripts":{"test":"example"}}'],
    ['composer', 'composer.json', '{"scripts":{"test":["@clear","example"]}}'],
    ['phpunit', 'phpunit.xml', ''],
    ['phpunit', 'phpunit.dist.xml', ''],
    ['phpunit', 'phpunit.xml.dist', ''],
  ])('finds %s by %s', (tool, file, text) => {
    expect(found({ [file]: text })).toEqual({ tool, file });
    expect(testCommandFiles.has(file)).toBe(true);
  });

  it('finds no pytest in settings that do not name it, and nothing in no files', () => {
    expect(
      found({ 'pyproject.toml': '[project]\nname = "pytest"', 'tox.ini': '' }),
    ).toBeUndefined();
    expect(found({})).toBeUndefined();
  });

  it.each([
    ['Example.sln', '*.sln'],
    ['Example.slnx', '*.slnx'],
    ['Example.App.csproj', '*.csproj'],
    ['Example.fsproj', '*.fsproj'],
  ])('finds dotnet by %s, and does not pass its name on', (name, file) => {
    expect(found({ [name]: '' })).toEqual({ tool: 'dotnet', file });
    expect(testCommandFiles.has(file)).toBe(true);
  });

  it('takes only .NET’s own endings for .NET, and not an ending alone', () => {
    for (const name of [
      '.sln',
      'sln',
      'Example.sln.md',
      'Example.vcxproj',
      'Example.csproj.user',
    ]) {
      expect(testCommandFileOf(name)).toBeUndefined();
    }
    expect(found({ '.csproj': '', 'Example.slnf': '' })).toBeUndefined();
  });

  it.each([
    ['no scripts', '{"require":{}}'],
    ['an empty script', '{"scripts":{"test":" "}}'],
    ['an empty list', '{"scripts":{"test":[]}}'],
    ['a script that is no text', '{"scripts":{"test":{"run":"x"}}}'],
    ['a file that is not JSON', '{"scripts":'],
  ])('goes by PHPUnit’s settings after a composer.json with %s', (_what, text) => {
    expect(found({ 'composer.json': text })).toBeUndefined();
    const file = 'phpunit.xml.dist';
    expect(found({ 'composer.json': text, [file]: '' })).toEqual({ tool: 'phpunit', file });
  });

  it('prefers Composer’s script to PHPUnit, and phpunit.xml to what it overrides', () => {
    const files = { 'phpunit.xml.dist': '', 'phpunit.xml': '' };
    expect(found(files)?.file).toBe('phpunit.xml');
    const script = JSON.stringify({ scripts: { test: marker } });
    const answer = found({ ...files, 'composer.json': script });
    expect(answer).toEqual({ tool: 'composer', file: 'composer.json' });
  });

  it('prefers a script to a Makefile, and a Makefile to the rest', () => {
    const files = { 'Cargo.toml': '', Makefile: 'test:' };
    expect(found(files)?.tool).toBe('make');
    expect(found({ ...files, 'package.json': aPackage(marker) })?.tool).toBe('npm');
  });

  it('passes on nothing of a script', () => {
    const answer = found({ 'package.json': aPackage(marker, { packageManager: `npm@${marker}` }) });
    expect(answer).toBeDefined();
    expect(JSON.stringify(answer)).not.toContain(marker);
  });

  it('names programs that a runner finds by name', () => {
    expect(testTools).toHaveLength(13);
    for (const [program] of [...Object.values(testCommands), ...Object.values(installCommands)]) {
      expect(program).toMatch(/^[a-z]+$/);
    }
  });
});

describe('findInstallTool', () => {
  it('goes by the lockfile alone', () => {
    expect(findInstallTool({ names: new Set(['Makefile', 'yarn.lock']) })).toBe('yarn');
    expect(findInstallTool({ names: new Set(['package.json']) })).toBeUndefined();
  });
});
