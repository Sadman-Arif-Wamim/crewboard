import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import type { ExportEntry, SourceImport, WorkspacePackage } from './check.ts';

const pnpmTimeoutMs = 30_000;
const sourceFilePattern = /\.[cm]?[jt]sx?$/;
const skippedFolders: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'coverage',
  'reports',
  '.stryker-tmp',
  'playwright-report',
  'test-results',
]);

interface PnpmProject {
  readonly path: string;
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dependencyNames(
  manifest: Readonly<Record<string, unknown>>,
  field: string,
): readonly string[] {
  const value = manifest[field];
  return isRecord(value) ? Object.keys(value) : [];
}

function parseExports(value: unknown): readonly ExportEntry[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.some((key) => key.startsWith('.'))) {
      return keys.map((key) => ({ subpath: key, exposed: value[key] !== null }));
    }
  }
  // A string, an array or a conditions object all describe the main entry only.
  return [{ subpath: '.', exposed: value !== null }];
}

/** Lists workspace package folders using pnpm itself, so the result follows pnpm-workspace.yaml exactly. */
function listPackageDirs(rootDir: string): readonly string[] {
  const pnpm = process.env['npm_execpath'];
  if (pnpm === undefined) {
    throw new Error('Run this through `pnpm check:boundaries`, which tells it where pnpm is.');
  }
  const output = execFileSync(
    process.execPath,
    [pnpm, 'ls', '--recursive', '--json', '--depth', '-1'],
    {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: pnpmTimeoutMs,
    },
  );
  const projects: unknown = JSON.parse(output);
  if (!Array.isArray(projects)) {
    throw new Error('Unexpected output from `pnpm ls`.');
  }
  return projects
    .filter(
      (project): project is PnpmProject => isRecord(project) && typeof project['path'] === 'string',
    )
    .map((project) => project.path)
    .filter((path) => relative(rootDir, path) !== '');
}

function listSourceFiles(dir: string): readonly string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(
      (path) =>
        sourceFilePattern.test(path) && !path.split(sep).some((part) => skippedFolders.has(part)),
    )
    .map((path) => join(dir, path));
}

function readImports(rootDir: string, file: string): readonly SourceImport[] {
  const info = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
  const relativeFile = toPosix(relative(rootDir, file));
  return [...info.importedFiles, ...info.typeReferenceDirectives].map((reference) => ({
    file: relativeFile,
    specifier: reference.fileName,
  }));
}

function readPackage(rootDir: string, dir: string): WorkspacePackage {
  const manifest: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (!isRecord(manifest) || typeof manifest['name'] !== 'string') {
    throw new Error(`${join(dir, 'package.json')} has no name.`);
  }
  return {
    name: manifest['name'],
    dir: toPosix(relative(rootDir, dir)),
    runtimeDependencies: [
      ...dependencyNames(manifest, 'dependencies'),
      ...dependencyNames(manifest, 'peerDependencies'),
      ...dependencyNames(manifest, 'optionalDependencies'),
    ],
    devDependencies: dependencyNames(manifest, 'devDependencies'),
    exports: parseExports(manifest['exports']),
    imports: listSourceFiles(dir).flatMap((file) => readImports(rootDir, file)),
  };
}

export function readWorkspace(rootDir: string): readonly WorkspacePackage[] {
  return listPackageDirs(rootDir).map((dir) => readPackage(rootDir, dir));
}
