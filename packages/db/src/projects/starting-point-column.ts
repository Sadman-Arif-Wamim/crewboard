import { parseStartingPoint, seedOf, type StartingPoint } from '@crewboard/domain';
import { nullableStringField } from '../rows.ts';

/** `projects.seed` for a starting point: the seed's name, or NULL for an empty repository. */
export function seedColumn(startingPoint: StartingPoint): string | null {
  return seedOf(startingPoint) ?? null;
}

/** The starting point a row's `seed` column records. Throws if it names no shipped seed. */
export function startingPointFrom(row: unknown): StartingPoint {
  const parsed = parseStartingPoint(nullableStringField(row, 'seed') ?? undefined);
  if (!parsed.ok) {
    throw new Error('A stored project names a seed this release does not ship.');
  }
  return parsed.value;
}
