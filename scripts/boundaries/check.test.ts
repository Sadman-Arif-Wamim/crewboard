import { describe, expect, it } from 'vitest';
import { findViolations, type WorkspacePackage } from './check.ts';

interface PackageOptions {
  readonly runtimeDependencies?: readonly string[];
  readonly devDependencies?: readonly string[];
  readonly exports?: WorkspacePackage['exports'];
  readonly imports?: readonly (readonly [file: string, specifier: string])[];
}

/** Builds `packages/<name>` named `@crewboard/<name>`, exporting only `.` unless told otherwise. */
function aPackage(name: string, options: PackageOptions = {}): WorkspacePackage {
  return anyPackage(`@crewboard/${name}`, `packages/${name}`, options);
}

function anApp(name: string, options: PackageOptions = {}): WorkspacePackage {
  return anyPackage(`@crewboard/${name}`, `apps/${name}`, options);
}

function anyPackage(name: string, dir: string, options: PackageOptions): WorkspacePackage {
  return {
    name,
    dir,
    runtimeDependencies: options.runtimeDependencies ?? [],
    devDependencies: options.devDependencies ?? [],
    exports: 'exports' in options ? options.exports : [{ subpath: '.', exposed: true }],
    imports: (options.imports ?? []).map(([file, specifier]) => ({
      file: `${dir}/${file}`,
      specifier,
    })),
  };
}

function messagesFor(packages: readonly WorkspacePackage[]): readonly string[] {
  return findViolations(packages).map(
    (violation) => `${violation.packageName}: ${violation.message}`,
  );
}

describe('findViolations', () => {
  it('accepts an empty workspace', () => {
    expect(findViolations([])).toEqual([]);
  });

  describe('dependency direction', () => {
    it('accepts every layer depending further inward', () => {
      const packages = [
        aPackage('kernel'),
        aPackage('domain', { runtimeDependencies: ['@crewboard/kernel'] }),
        aPackage('app', { runtimeDependencies: ['@crewboard/domain', '@crewboard/kernel'] }),
        aPackage('db', { runtimeDependencies: ['@crewboard/app'] }),
        anApp('server', { runtimeDependencies: ['@crewboard/db', '@crewboard/app'] }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });

    it('rejects domain depending on app', () => {
      const packages = [
        aPackage('domain', { runtimeDependencies: ['@crewboard/app'] }),
        aPackage('app'),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('@crewboard/domain: depends on @crewboard/app'),
      ]);
    });

    it('rejects kernel depending on domain through devDependencies', () => {
      const packages = [
        aPackage('kernel', { devDependencies: ['@crewboard/domain'] }),
        aPackage('domain'),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('@crewboard/kernel: depends on @crewboard/domain'),
      ]);
    });

    it('rejects an adapter depending on another adapter', () => {
      const packages = [
        aPackage('db', { runtimeDependencies: ['@crewboard/telemetry'] }),
        aPackage('telemetry'),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('depends on @crewboard/telemetry'),
      ]);
    });

    it('rejects anything depending on an app', () => {
      const packages = [
        anApp('server', { runtimeDependencies: ['@crewboard/worker'] }),
        anApp('worker'),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('depends on @crewboard/worker'),
      ]);
    });

    it('rejects a package with no layer', () => {
      expect(messagesFor([aPackage('pipeline-spec')])).toEqual([
        '@crewboard/pipeline-spec: has no layer; assign it one in scripts/boundaries/check.ts',
      ]);
    });
  });

  describe('public surfaces', () => {
    it('accepts an import of a declared dependency through an exported subpath', () => {
      const packages = [
        aPackage('kernel', {
          exports: [
            { subpath: '.', exposed: true },
            { subpath: './errors', exposed: true },
          ],
        }),
        aPackage('domain', {
          runtimeDependencies: ['@crewboard/kernel'],
          imports: [
            ['src/ticket.ts', '@crewboard/kernel'],
            ['src/ticket.ts', '@crewboard/kernel/errors'],
          ],
        }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });

    it('rejects a deep import outside the exports map', () => {
      const packages = [
        aPackage('kernel'),
        aPackage('domain', {
          runtimeDependencies: ['@crewboard/kernel'],
          imports: [['src/ticket.ts', '@crewboard/kernel/src/result.ts']],
        }),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining("'./src/result.ts' is not in the exports map of @crewboard/kernel"),
      ]);
    });

    it('accepts a subpath matched by an exports pattern', () => {
      const packages = [
        aPackage('kernel', { exports: [{ subpath: './ids/*', exposed: true }] }),
        aPackage('domain', {
          runtimeDependencies: ['@crewboard/kernel'],
          imports: [['src/ticket.ts', '@crewboard/kernel/ids/ticket-id']],
        }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });

    it('rejects a subpath that a more specific pattern blocks with null', () => {
      const packages = [
        aPackage('kernel', {
          exports: [
            { subpath: './*', exposed: true },
            { subpath: './internal/*', exposed: false },
          ],
        }),
        aPackage('domain', {
          runtimeDependencies: ['@crewboard/kernel'],
          imports: [['src/ticket.ts', '@crewboard/kernel/internal/clock']],
        }),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining("'./internal/clock' is not in the exports map"),
      ]);
    });

    it('rejects importing a package that has no exports map', () => {
      const packages = [
        aPackage('kernel', { exports: undefined }),
        aPackage('domain', {
          runtimeDependencies: ['@crewboard/kernel'],
          imports: [['src/ticket.ts', '@crewboard/kernel']],
        }),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('@crewboard/kernel has no exports map'),
      ]);
    });

    it('rejects importing a workspace package that is not declared as a dependency', () => {
      const packages = [
        aPackage('kernel'),
        aPackage('domain', { imports: [['src/ticket.ts', '@crewboard/kernel']] }),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('without declaring it as a dependency'),
      ]);
    });

    it('rejects a relative import that reaches into another package', () => {
      const packages = [
        aPackage('kernel'),
        aPackage('domain', { imports: [['src/ticket.ts', '../../kernel/src/result.ts']] }),
      ];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining('reaches outside the package'),
      ]);
    });

    it('accepts a relative import inside the package', () => {
      const packages = [
        aPackage('kernel', { imports: [['src/ids/ticket-id.ts', '../result.ts']] }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });
  });

  describe('pure core', () => {
    it('rejects a node: built-in import in kernel', () => {
      const packages = [aPackage('kernel', { imports: [['src/clock.ts', 'node:fs']] })];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining("'node:fs' is a Node built-in"),
      ]);
    });

    it('rejects a bare built-in import in app', () => {
      const packages = [aPackage('app', { imports: [['src/create-ticket.ts', 'fs/promises']] })];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining("'fs/promises' is a Node built-in"),
      ]);
    });

    it('rejects a built-in pulled in by a type reference directive in domain', () => {
      const packages = [aPackage('domain', { imports: [['src/ticket.ts', 'node']] })];
      expect(messagesFor(packages)).toEqual([expect.stringContaining('not on the allowlist')]);
    });

    it('rejects a third-party import in domain', () => {
      const packages = [aPackage('domain', { imports: [['src/ticket.ts', 'lodash']] })];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining("'lodash' is a third-party package not on the allowlist"),
      ]);
    });

    it('rejects a type-only third-party import in app', () => {
      // preProcessFile reports `import type` statements like any other import.
      const packages = [aPackage('app', { imports: [['src/ports.ts', 'pg']] })];
      expect(messagesFor(packages)).toEqual([
        expect.stringContaining("'pg' is a third-party package"),
      ]);
    });

    it('accepts zod and its subpaths in domain', () => {
      const packages = [
        aPackage('domain', {
          runtimeDependencies: ['zod'],
          imports: [
            ['src/events.ts', 'zod'],
            ['src/events.ts', 'zod/v4'],
          ],
        }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });

    it('rejects zod in kernel', () => {
      const packages = [
        aPackage('kernel', { runtimeDependencies: ['zod'], imports: [['src/result.ts', 'zod']] }),
      ];
      expect(messagesFor(packages)).toEqual([
        '@crewboard/kernel: depends on third-party package zod, which is not on the core allowlist',
        "@crewboard/kernel: packages/kernel/src/result.ts: 'zod' is a third-party package not on the allowlist",
      ]);
    });

    it('rejects a third-party runtime dependency in the core manifest even before it is imported', () => {
      expect(messagesFor([aPackage('app', { runtimeDependencies: ['pino'] })])).toEqual([
        expect.stringContaining('depends on third-party package pino'),
      ]);
    });

    it('accepts test tooling in core test files and devDependencies', () => {
      const packages = [
        aPackage('kernel', {
          devDependencies: ['vitest', 'fast-check'],
          imports: [
            ['src/result.test.ts', 'vitest'],
            ['src/result.test.ts', 'fast-check'],
            ['src/result.test.ts', 'node:assert'],
          ],
        }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });

    it('accepts built-ins and third-party packages in an adapter', () => {
      const packages = [
        aPackage('db', {
          runtimeDependencies: ['pg'],
          imports: [
            ['src/pool.ts', 'node:timers/promises'],
            ['src/pool.ts', 'pg'],
          ],
        }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });
  });

  describe('browser-safe packages', () => {
    it('rejects a node: built-in in the SDK source', () => {
      expect(
        messagesFor([aPackage('sdk', { imports: [['src/client.ts', 'node:crypto']] })]),
      ).toEqual([expect.stringContaining('this package also runs in browsers')]);
    });

    it('rejects a bare built-in in the SDK source', () => {
      expect(messagesFor([aPackage('sdk', { imports: [['src/retry.ts', 'timers']] })])).toEqual([
        expect.stringContaining('this package also runs in browsers'),
      ]);
    });

    it('accepts built-ins in SDK tests and in its Node.js generator script', () => {
      const packages = [
        aPackage('sdk', {
          imports: [
            ['src/client.test.ts', 'node:fs'],
            ['scripts/generate.ts', 'node:fs/promises'],
          ],
        }),
      ];
      expect(findViolations(packages)).toEqual([]);
    });

    it('rejects a built-in in the board’s source, but not in its browser tests', () => {
      const board = anApp('web', {
        imports: [
          ['src/api.ts', 'node:crypto'],
          ['e2e/support/authenticator.ts', 'node:crypto'],
          ['vite.config.ts', 'node:path'],
        ],
      });
      expect(messagesFor([board])).toEqual([
        expect.stringContaining("apps/web/src/api.ts: 'node:crypto' is a Node built-in"),
      ]);
    });

    it('rejects the SDK depending on an app', () => {
      expect(
        messagesFor([aPackage('sdk', { devDependencies: ['@crewboard/server'] }), anApp('server')]),
      ).toEqual([expect.stringContaining('depends on @crewboard/server')]);
    });
  });

  describe('kernel subpaths', () => {
    const kernel = aPackage('kernel', {
      exports: [
        { subpath: '.', exposed: true },
        { subpath: './system', exposed: true },
        { subpath: './testing', exposed: true },
      ],
    });

    function importingKernel(
      name: string,
      file: string,
      specifier: string,
      at: 'packages' | 'apps' = 'packages',
    ): readonly WorkspacePackage[] {
      const options = {
        runtimeDependencies: ['@crewboard/kernel'],
        imports: [[file, specifier]],
      } as const;
      return [kernel, at === 'apps' ? anApp(name, options) : aPackage(name, options)];
    }

    it.each(['domain', 'app'])('rejects %s reading the system clock', (name) => {
      expect(
        messagesFor(importingKernel(name, 'src/use-case.ts', '@crewboard/kernel/system')),
      ).toEqual([
        expect.stringContaining('the core receives Clock, IdGenerator and Random instead'),
      ]);
    });

    it('accepts a composition root wiring the system implementations', () => {
      expect(
        findViolations(
          importingKernel('server', 'src/main.ts', '@crewboard/kernel/system', 'apps'),
        ),
      ).toEqual([]);
    });

    it('accepts an adapter using the system implementations', () => {
      expect(
        findViolations(importingKernel('db', 'src/pool.ts', '@crewboard/kernel/system')),
      ).toEqual([]);
    });

    it('rejects test support in production code', () => {
      expect(
        messagesFor(importingKernel('app', 'src/use-case.ts', '@crewboard/kernel/testing')),
      ).toEqual([expect.stringContaining('may only be imported from test files')]);
    });

    it('rejects test support in an app', () => {
      expect(
        messagesFor(importingKernel('server', 'src/main.ts', '@crewboard/kernel/testing', 'apps')),
      ).toEqual([expect.stringContaining('may only be imported from test files')]);
    });

    it.each(['domain', 'app'])(
      'accepts %s tests using both test support and system implementations',
      (name) => {
        const packages = [
          kernel,
          aPackage(name, {
            devDependencies: ['@crewboard/kernel'],
            imports: [
              ['src/use-case.test.ts', '@crewboard/kernel/testing'],
              ['src/use-case.test.ts', '@crewboard/kernel/system'],
            ],
          }),
        ];
        expect(findViolations(packages)).toEqual([]);
      },
    );

    it('accepts the simulator using test support in production code', () => {
      expect(
        findViolations(importingKernel('sim', 'src/world.ts', '@crewboard/kernel/testing')),
      ).toEqual([]);
    });
  });
});
