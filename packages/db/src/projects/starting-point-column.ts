import {
  importedOrigin,
  parseStartingPoint,
  seedOf,
  type RepositoryOrigin,
} from '@crewboard/domain';
import { booleanField, nullableStringField } from '../rows.ts';

/** The columns of `projects` that say where its repository comes from. */
export const originColumns = 'seed, is_imported';

/** The values of `originColumns`: the seed's name if it has one, and whether it is imported. */
export function originValues(origin: RepositoryOrigin): readonly [string | null, boolean] {
  return [seedOf(origin) ?? null, origin.kind === 'import'];
}

/** The origin a row's `originColumns` record. Throws if they name no shipped seed. */
export function startingPointFrom(row: unknown): RepositoryOrigin {
  if (booleanField(row, 'is_imported')) {
    return importedOrigin;
  }
  const parsed = parseStartingPoint(nullableStringField(row, 'seed') ?? undefined);
  if (!parsed.ok) {
    throw new Error('A stored project names a seed this release does not ship.');
  }
  return parsed.value;
}
