import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { queryOnce, type Pingable } from './pool.ts';
import { booleanField, stringField } from './rows.ts';

/** A role attribute that lets a connection see past row-level security. */
export type RlsBypass = 'superuser' | 'bypassrls';

/** The connection's role would escape row-level security, so tenancy would not be enforced. */
export interface UnsafeDatabaseRole extends DomainError<'UnsafeDatabaseRole'> {
  readonly role: string;
  /** Never empty. */
  readonly bypasses: readonly [RlsBypass, ...RlsBypass[]];
}

/** What the role check found in `pg_roles`. */
export interface RoleAttributes {
  readonly role: string;
  readonly isSuperuser: boolean;
  readonly bypassesRls: boolean;
}

/** Decides whether a role is safe for the application to connect as (architecture rule 4). */
export function judgeRole(attributes: RoleAttributes): Result<string, UnsafeDatabaseRole> {
  const bypasses: RlsBypass[] = [];
  if (attributes.isSuperuser) {
    bypasses.push('superuser');
  }
  if (attributes.bypassesRls) {
    bypasses.push('bypassrls');
  }
  const [first, ...rest] = bypasses;
  if (first === undefined) {
    return ok(attributes.role);
  }
  const what = attributes.isSuperuser ? 'is a superuser' : 'has BYPASSRLS';
  return err({
    code: 'UnsafeDatabaseRole',
    message:
      `The database role "${attributes.role}" ${what}, so row-level security would not apply ` +
      "and organizations could see each other's data. Connect as the crewboard_app role instead.",
    role: attributes.role,
    bypasses: [first, ...rest],
  });
}

const roleSql =
  'SELECT current_user AS role, rolsuper AS is_superuser, rolbypassrls AS bypasses_rls ' +
  'FROM pg_roles WHERE rolname = current_user';

/**
 * Checks that the pool connects as a role that row-level security applies to: neither a
 * superuser nor a role with BYPASSRLS. Returns the role's name. Rejects if the database cannot
 * be reached or `signal` aborts first.
 */
export async function checkDatabaseRole(
  pool: Pingable,
  signal: AbortSignal,
): Promise<Result<string, UnsafeDatabaseRole>> {
  const result = await queryOnce(pool, roleSql, signal);
  const rows =
    typeof result === 'object' && result !== null && 'rows' in result ? result.rows : undefined;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Expected pg_roles to describe the current role in exactly one row.');
  }
  const row: unknown = rows[0];
  return judgeRole({
    role: stringField(row, 'role'),
    isSuperuser: booleanField(row, 'is_superuser'),
    bypassesRls: booleanField(row, 'bypasses_rls'),
  });
}
