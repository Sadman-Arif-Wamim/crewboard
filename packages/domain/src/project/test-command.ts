// How a project seems to run its tests, told from the files at its top (ADR 0055). It is a hint for
// agents and people: nothing here is run, and the pipeline decides what is. Every command is one of
// this table's own. A project's scripts are only looked for, and none of their text is passed on.

/** The commands crewboard knows, as a pipeline file writes them. */
export const testCommands = {
  npm: ['npm', 'test'],
  pnpm: ['pnpm', 'test'],
  yarn: ['yarn', 'test'],
  bun: ['bun', 'run', 'test'],
  make: ['make', 'test'],
  cargo: ['cargo', 'test'],
  go: ['go', 'test', './...'],
  pytest: ['pytest'],
  maven: ['mvn', 'test'],
  // Through sh: a runner finds programs by name only, and the file may not be marked executable.
  gradle: ['sh', 'gradlew', 'test'],
  dotnet: ['dotnet', 'test'],
  composer: ['composer', 'test'],
  // Through php, as gradlew through sh: Composer installs PHPUnit into the project.
  phpunit: ['php', 'vendor/bin/phpunit'],
} as const satisfies Readonly<Record<string, readonly [string, ...string[]]>>;
export type TestTool = keyof typeof testCommands;

// Safe: Object.keys of the table above lists exactly its keys.
export const testTools = Object.keys(testCommands) as readonly TestTool[];

/** The package managers whose lockfile says how dependencies are installed. */
export const installCommands = {
  npm: ['npm', 'ci'],
  pnpm: ['pnpm', 'install', '--frozen-lockfile'],
  yarn: ['yarn', 'install', '--frozen-lockfile'],
  bun: ['bun', 'install', '--frozen-lockfile'],
} as const satisfies Readonly<Record<string, readonly [string, ...string[]]>>;
export type InstallTool = keyof typeof installCommands;
// Safe: as above.
export const installTools = Object.keys(installCommands) as readonly InstallTool[];

const lockfiles: Readonly<Record<string, InstallTool>> = {
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
};

const makefiles = ['GNUmakefile', 'makefile', 'Makefile'];

/** The files at the project's top whose text is needed. */
export const testCommandTexts = [
  ...['package.json', ...makefiles],
  ...['pyproject.toml', 'setup.cfg', 'tox.ini', 'composer.json'],
] as const;
/** PHPUnit's own settings, in the order it looks for them. */
const phpunitFiles = ['phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist'] as const;
/** The files at the project's top of which only the name counts. */
const namedOnly = [
  ...['Cargo.toml', 'go.mod', 'pytest.ini', 'pom.xml', 'gradlew'],
  ...phpunitFiles,
] as const;
/** .NET's solutions and projects. Each has a name of the project's own, so only its ending is told. */
const dotnetFiles = ['*.slnx', '*.sln', '*.csproj', '*.fsproj'] as const;
/** What `findTestCommand` looks for: files by their name, and `dotnetFiles` by their ending. */
export const testCommandFiles: ReadonlySet<string> = new Set([
  ...[...testCommandTexts, ...namedOnly, ...dotnetFiles],
  ...Object.keys(lockfiles),
]);

/** Which of `testCommandFiles` a file at the project's top is; undefined if none. */
export function testCommandFileOf(name: string): string | undefined {
  return testCommandFiles.has(name)
    ? name
    : dotnetFiles.find((file) => name.length >= file.length && name.endsWith(file.slice(1)));
}

export interface FoundTestCommand {
  readonly tool: TestTool;
  /** The file it was told by, one of `testCommandFiles`. */
  readonly file: string;
}

/**
 * What is at the project's top: the regular files, as `testCommandFileOf` names them, and the text of
 * those that are read.
 */
export interface TopFiles {
  readonly names: ReadonlySet<string>;
  readonly texts: ReadonlyMap<string, string>;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsedObject(text: string | undefined): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(text ?? '{}');
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The package manager whose lockfile the project has; undefined without one. */
export function findInstallTool({ names }: Pick<TopFiles, 'names'>): InstallTool | undefined {
  const file = Object.keys(lockfiles).find((name) => names.has(name));
  return file === undefined ? undefined : lockfiles[file];
}

function packageTool(top: TopFiles): InstallTool | undefined {
  const { scripts, packageManager } = parsedObject(top.texts.get('package.json'));
  const test = isObject(scripts) ? scripts['test'] : undefined;
  // What `npm init` writes stands for having no tests.
  if (typeof test !== 'string' || test.trim() === '' || test.includes('no test specified')) {
    return undefined;
  }
  const named = installTools.find(
    (tool) => typeof packageManager === 'string' && packageManager.startsWith(`${tool}@`),
  );
  return named ?? findInstallTool(top) ?? 'npm';
}

/** Whether a composer.json has a script named test: one command, or a list of them. */
function hasComposerTest(text: string | undefined): boolean {
  const { scripts } = parsedObject(text);
  const test = isObject(scripts) ? scripts['test'] : undefined;
  const commands: readonly unknown[] = Array.isArray(test) ? test : [test];
  return commands.some((command) => typeof command === 'string' && command.trim() !== '');
}

/** Whether a Makefile has a target named test, alone on its line or among others. */
function hasTestTarget(makefile: string): boolean {
  // Line by line, not with one pattern: the file is untrusted, and a pattern could take very long.
  return makefile.split('\n').some((line) => {
    const colon = line.indexOf(':');
    const targets = line.slice(0, Math.max(0, colon));
    // `test := x` sets a variable. A line that starts with a tab belongs to a recipe.
    return (
      !/^[\t#]|=/.test(targets) &&
      !/^::?=/.test(line.slice(colon, colon + 3)) &&
      targets.split(/\s/).includes('test')
    );
  });
}

/** The first command that the project's files speak for; undefined if none does. */
export function findTestCommand(top: TopFiles): FoundTestCommand | undefined {
  const { names, texts } = top;
  const script = packageTool(top);
  if (script !== undefined) {
    return { tool: script, file: 'package.json' };
  }
  const makefile = makefiles.find((name) => names.has(name));
  if (makefile !== undefined && hasTestTarget(texts.get(makefile) ?? '')) {
    return { tool: 'make', file: makefile };
  }
  const settings: readonly (readonly [TestTool, string, RegExp?])[] = [
    ['cargo', 'Cargo.toml'],
    ['go', 'go.mod'],
    ['pytest', 'pytest.ini'],
    ['pytest', 'pyproject.toml', /^\[tool\.pytest\b/m],
    ['pytest', 'setup.cfg', /^\[tool:pytest\]/m],
    ['pytest', 'tox.ini', /^\[pytest\]/m],
    ['maven', 'pom.xml'],
    ['gradle', 'gradlew'],
    ...dotnetFiles.map((file) => ['dotnet', file] as const),
  ];
  const found = settings.find(
    ([, file, pattern]) =>
      names.has(file) && (pattern === undefined || pattern.test(texts.get(file) ?? '')),
  );
  if (found !== undefined) {
    return { tool: found[0], file: found[1] };
  }
  if (hasComposerTest(texts.get('composer.json'))) {
    return { tool: 'composer', file: 'composer.json' };
  }
  const phpunit = phpunitFiles.find((name) => names.has(name));
  return phpunit === undefined ? undefined : { tool: 'phpunit', file: phpunit };
}
