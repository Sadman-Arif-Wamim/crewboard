import { err, ok, type DomainError, type Result } from '@crewboard/kernel';

/**
 * Every seed a project can start from. The worker image ships one folder per name, and a test
 * there checks that the two lists match. A name is never removed: projects record it.
 */
export const seedNames = ['node-starter'] as const;

/** The name of a seed shipped in the worker image, such as `node-starter`. */
export type SeedName = (typeof seedNames)[number];

/** A seed as people choose it: its name, a short title and one line on what it holds. */
export interface Seed {
  readonly name: SeedName;
  readonly title: string;
  readonly description: string;
}

/** What people see of each seed. The compiler refuses a seed name without an entry. */
const seedTexts = {
  'node-starter': {
    title: 'Node.js starter',
    description: 'A small Node.js project with tests and no dependencies.',
  },
} as const satisfies Record<SeedName, Omit<Seed, 'name'>>;

/** Every seed, in the order of `seedNames`. */
export const seeds: readonly Seed[] = seedNames.map((name) => ({ name, ...seedTexts[name] }));

/** What a new project's repository holds in its first commit. */
export type StartingPoint =
  { readonly kind: 'empty' } | { readonly kind: 'seed'; readonly seed: SeedName };

/** The request names a seed that crewboard does not ship. */
export type UnknownSeed = DomainError<'UnknownSeed'>;

export const emptyStartingPoint: StartingPoint = { kind: 'empty' };

function isSeedName(name: string): name is SeedName {
  return seedNames.some((seed) => seed === name);
}

/**
 * Parses what a request says a project starts from: no seed means an empty repository. Seed
 * names are compared exactly, with no trimming or case folding, because they name folders.
 */
export function parseStartingPoint(seed: string | undefined): Result<StartingPoint, UnknownSeed> {
  if (seed === undefined) {
    return ok(emptyStartingPoint);
  }
  if (!isSeedName(seed)) {
    return err({
      code: 'UnknownSeed',
      message: `There is no seed named ${JSON.stringify(seed)}. Choose one of: ${seedNames.join(', ')}.`,
    });
  }
  return ok({ kind: 'seed', seed });
}

/** The seed a starting point names, or `undefined` when it starts empty, as storage keeps it. */
export function seedOf(startingPoint: StartingPoint): SeedName | undefined {
  return startingPoint.kind === 'seed' ? startingPoint.seed : undefined;
}
