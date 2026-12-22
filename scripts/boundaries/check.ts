import { builtinModules } from 'node:module';
import { posix } from 'node:path';

/** One `exports` key of a package and whether it exposes anything (a `null` target does not). */
export interface ExportEntry {
  readonly subpath: string;
  readonly exposed: boolean;
}

/** An import specifier found in a source file, or in a `/// <reference types>` directive. */
export interface SourceImport {
  /** Repository-relative POSIX path of the importing file. */
  readonly file: string;
  readonly specifier: string;
}

export interface WorkspacePackage {
  readonly name: string;
  /** Repository-relative POSIX path of the package folder, such as `packages/kernel`. */
  readonly dir: string;
  /** Packages named in `dependencies`, `peerDependencies` and `optionalDependencies`. */
  readonly runtimeDependencies: readonly string[];
  readonly devDependencies: readonly string[];
  /** `undefined` when the manifest has no `exports` field. */
  readonly exports: readonly ExportEntry[] | undefined;
  readonly imports: readonly SourceImport[];
}

export interface Violation {
  readonly packageName: string;
  readonly message: string;
}

const scope = '@crewboard/';

/** Higher ranks may depend on strictly lower ranks only: kernel <- domain <- app <- adapters <- apps. */
const packageRanks: ReadonlyMap<string, number> = new Map([
  [`${scope}kernel`, 0],
  // What each agent role may do, as data: domain builds capabilities from it (ADR 0044).
  [`${scope}role-contracts`, 1],
  [`${scope}domain`, 2],
  // Pure, like domain: the worker, runner and docs share it, and domain never needs it.
  [`${scope}pipeline-spec`, 2],
  [`${scope}app`, 3],
  [`${scope}db`, 4],
  [`${scope}telemetry`, 4],
  [`${scope}git`, 4],
  [`${scope}sim`, 4],
  [`${scope}sdk`, 4],
]);
const appRank = 5;

/** The pure core may import nothing from Node or npm except these packages. */
const coreAllowlist: ReadonlyMap<string, readonly string[]> = new Map([
  [`${scope}kernel`, []],
  [`${scope}role-contracts`, []],
  [`${scope}domain`, ['zod']],
  [`${scope}pipeline-spec`, ['zod']],
  [`${scope}app`, []],
]);

const builtins: ReadonlySet<string> = new Set(builtinModules);

/**
 * Packages that also run in browsers. Their source (`src/`, tests aside) may not import Node
 * built-ins; their tsconfig leaves out Node's types, so Node-only globals fail the type check.
 */
const browserSafe: ReadonlySet<string> = new Set([`${scope}sdk`, `${scope}web`]);

/** Real clocks and randomness live here; the deterministic core must not reach them (rule 9). */
const systemSubpath = './system';
const deterministicCore: ReadonlySet<string> = new Set([`${scope}domain`, `${scope}app`]);

/** Seeded test doubles live here; only tests and the simulator use them outside test files. */
const testingSubpath = './testing';
const testingConsumers: ReadonlySet<string> = new Set([`${scope}sim`]);

function rankOf(pkg: WorkspacePackage): number | undefined {
  return pkg.dir.startsWith('apps/') ? appRank : packageRanks.get(pkg.name);
}

function isRelative(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  );
}

function isBuiltin(specifier: string): boolean {
  return (
    specifier.startsWith('node:') ||
    builtins.has(specifier) ||
    builtins.has(specifier.split('/')[0] ?? '')
  );
}

/** `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return (specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)).join('/');
}

function isTestFile(file: string): boolean {
  return /\.test\.[cm]?[jt]sx?$/.test(file);
}

/** Follows Node's rules: an exact key wins, otherwise the pattern with the longest prefix before `*`. */
function isExported(exports: readonly ExportEntry[], subpath: string): boolean {
  const exact = exports.find((entry) => entry.subpath === subpath);
  if (exact !== undefined) {
    return exact.exposed;
  }
  let best: { readonly entry: ExportEntry; readonly prefixLength: number } | undefined;
  for (const entry of exports) {
    const star = entry.subpath.indexOf('*');
    if (star === -1) {
      continue;
    }
    const prefix = entry.subpath.slice(0, star);
    const suffix = entry.subpath.slice(star + 1);
    const matches =
      subpath.length >= entry.subpath.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix);
    if (matches && (best === undefined || prefix.length > best.prefixLength)) {
      best = { entry, prefixLength: prefix.length };
    }
  }
  return best?.entry.exposed ?? false;
}

function checkDependencies(
  pkg: WorkspacePackage,
  rank: number,
  byName: ReadonlyMap<string, WorkspacePackage>,
): readonly Violation[] {
  const violations: Violation[] = [];
  for (const dependency of [...pkg.runtimeDependencies, ...pkg.devDependencies]) {
    const target = byName.get(dependency);
    if (target === undefined) {
      continue;
    }
    const targetRank = rankOf(target);
    if (targetRank !== undefined && targetRank >= rank) {
      violations.push({
        packageName: pkg.name,
        message: `depends on ${dependency}, which is not further inward (kernel <- domain <- app <- adapters <- apps)`,
      });
    }
  }
  return violations;
}

function checkImport(
  pkg: WorkspacePackage,
  sourceImport: SourceImport,
  byName: ReadonlyMap<string, WorkspacePackage>,
): Violation | undefined {
  const { file, specifier } = sourceImport;
  const at = `${file}: '${specifier}'`;

  if (isRelative(specifier)) {
    const resolved = posix.join(posix.dirname(file), specifier);
    return resolved === pkg.dir || resolved.startsWith(`${pkg.dir}/`)
      ? undefined
      : { packageName: pkg.name, message: `${at} reaches outside the package` };
  }

  const allowlist = coreAllowlist.get(pkg.name);
  const isProductionCode = !isTestFile(file);
  if (allowlist !== undefined && isProductionCode && isBuiltin(specifier)) {
    return { packageName: pkg.name, message: `${at} is a Node built-in; the core does no I/O` };
  }

  if (
    browserSafe.has(pkg.name) &&
    isProductionCode &&
    file.startsWith(`${pkg.dir}/src/`) &&
    isBuiltin(specifier)
  ) {
    return {
      packageName: pkg.name,
      message: `${at} is a Node built-in; this package also runs in browsers`,
    };
  }

  const targetName = packageNameOf(specifier);
  const target = byName.get(targetName);
  if (target === undefined) {
    if (
      allowlist !== undefined &&
      isProductionCode &&
      !isBuiltin(specifier) &&
      !allowlist.includes(targetName)
    ) {
      return {
        packageName: pkg.name,
        message: `${at} is a third-party package not on the allowlist`,
      };
    }
    return undefined;
  }

  const declared =
    pkg.runtimeDependencies.includes(targetName) || pkg.devDependencies.includes(targetName);
  if (!declared) {
    return {
      packageName: pkg.name,
      message: `${at} imports ${targetName} without declaring it as a dependency`,
    };
  }
  const subpath = specifier === targetName ? '.' : `.${specifier.slice(targetName.length)}`;
  if (target.exports === undefined) {
    return { packageName: pkg.name, message: `${at}: ${targetName} has no exports map` };
  }
  if (!isExported(target.exports, subpath)) {
    return {
      packageName: pkg.name,
      message: `${at}: '${subpath}' is not in the exports map of ${targetName}`,
    };
  }
  if (isProductionCode && subpath === systemSubpath && deterministicCore.has(pkg.name)) {
    return {
      packageName: pkg.name,
      message: `${at} reads real time or randomness; the core receives Clock, IdGenerator and Random instead (rule 9)`,
    };
  }
  if (isProductionCode && subpath === testingSubpath && !testingConsumers.has(pkg.name)) {
    return {
      packageName: pkg.name,
      message: `${at} is test support and may only be imported from test files`,
    };
  }
  return undefined;
}

function checkCoreManifest(
  pkg: WorkspacePackage,
  allowlist: readonly string[],
  byName: ReadonlyMap<string, WorkspacePackage>,
): readonly Violation[] {
  return pkg.runtimeDependencies
    .filter((dependency) => !byName.has(dependency) && !allowlist.includes(dependency))
    .map((dependency) => ({
      packageName: pkg.name,
      message: `depends on third-party package ${dependency}, which is not on the core allowlist`,
    }));
}

/**
 * Checks the workspace against the dependency rule (ADR 0007): layers point inward, packages are used
 * only through their `exports` map, and the pure core imports nothing from Node or npm beyond its allowlist.
 */
export function findViolations(packages: readonly WorkspacePackage[]): readonly Violation[] {
  const byName: ReadonlyMap<string, WorkspacePackage> = new Map(
    packages.map((pkg) => [pkg.name, pkg]),
  );
  const violations: Violation[] = [];

  for (const pkg of packages) {
    const rank = rankOf(pkg);
    if (rank === undefined) {
      violations.push({
        packageName: pkg.name,
        message: `has no layer; assign it one in scripts/boundaries/check.ts`,
      });
      continue;
    }
    violations.push(...checkDependencies(pkg, rank, byName));

    const allowlist = coreAllowlist.get(pkg.name);
    if (allowlist !== undefined) {
      violations.push(...checkCoreManifest(pkg, allowlist, byName));
    }

    for (const sourceImport of pkg.imports) {
      const violation = checkImport(pkg, sourceImport, byName);
      if (violation !== undefined) {
        violations.push(violation);
      }
    }
  }
  return violations;
}
