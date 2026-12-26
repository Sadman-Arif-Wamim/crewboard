// The project that the tests of setup install (ADR 0054): one dependency, which only the tests' own
// registry has, and a test that needs it. Nothing ignores node_modules, so a run that committed what
// setup made would show it. Run as a program, it writes the project into the folder it is given.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** The registry's address, as the runner's gateway reaches it. */
export const registryAddress = 'registry:4873';
export const dependency = { name: 'example-dependency', version: '1.0.0' } as const;
export const tarballPath = `/${dependency.name}/-/${dependency.name}-${dependency.version}.tgz`;

const manifest = {
  ...{ name: 'example-project', version: '1.0.0', private: true, type: 'module' },
  dependencies: { [dependency.name]: dependency.version },
};

/** The project's files, whose lockfile names the registry at `address`. */
export function projectFiles(address: string = registryAddress): Readonly<Record<string, string>> {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const { name, version, dependencies } = manifest;
  return {
    '.npmrc': `registry=http://${address}/\naudit=false\nfund=false\nupdate-notifier=false\nfetch-retries=0\n`,
    'package.json': json({ ...manifest, scripts: { test: 'node --test' } }),
    'package-lock.json': json({
      ...{ name, version, lockfileVersion: 3, requires: true },
      packages: {
        '': { name, version, dependencies },
        [`node_modules/${dependency.name}`]: {
          version: dependency.version,
          resolved: `http://${address}${tarballPath}`,
        },
      },
    }),
    'test/dependency.test.js': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { greet } from '${dependency.name}';

test('the dependency is installed', () => {
  assert.equal(greet('world'), 'Hello, world!');
});
`,
  };
}

/** Writes files into a folder, by their paths in it. */
export async function writeAll(
  folder: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), text);
  }
}

const target = process.argv[2];
if (import.meta.main && target !== undefined) {
  await writeAll(target, projectFiles());
}
