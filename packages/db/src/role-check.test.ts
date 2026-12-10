import { describe, expect, it } from 'vitest';
import type { Pingable } from './pool.ts';
import { checkDatabaseRole, judgeRole } from './role-check.ts';

describe('judgeRole', () => {
  it('accepts a role that row-level security applies to', () => {
    expect(judgeRole({ role: 'crewboard_app', isSuperuser: false, bypassesRls: false })).toEqual({
      ok: true,
      value: 'crewboard_app',
    });
  });

  it('refuses a superuser and says why', () => {
    const result = judgeRole({ role: 'postgres', isSuperuser: true, bypassesRls: true });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'UnsafeDatabaseRole', role: 'postgres', bypasses: ['superuser', 'bypassrls'] },
    });
    if (!result.ok) {
      expect(result.error.message).toContain('"postgres" is a superuser');
      expect(result.error.message).toContain('crewboard_app');
    }
  });

  it('refuses a role with BYPASSRLS', () => {
    const result = judgeRole({ role: 'reporting', isSuperuser: false, bypassesRls: true });
    expect(result).toMatchObject({ ok: false, error: { bypasses: ['bypassrls'] } });
    if (!result.ok) {
      expect(result.error.message).toContain('"reporting" has BYPASSRLS');
    }
  });
});

function aPoolReturning(result: unknown): Pingable & { readonly queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    connect: () =>
      Promise.resolve({
        query: (sql: string) => {
          queries.push(sql);
          return Promise.resolve(result);
        },
        release: () => undefined,
        on: () => undefined,
        off: () => undefined,
      }),
  };
}

describe('checkDatabaseRole', () => {
  it('reads the current role from pg_roles', async () => {
    const pool = aPoolReturning({
      rows: [{ role: 'crewboard_app', is_superuser: false, bypasses_rls: false }],
    });
    await expect(checkDatabaseRole(pool, AbortSignal.timeout(1_000))).resolves.toEqual({
      ok: true,
      value: 'crewboard_app',
    });
    expect(pool.queries.join()).toContain('pg_roles');
  });

  it('refuses a superuser', async () => {
    const pool = aPoolReturning({
      rows: [{ role: 'postgres', is_superuser: true, bypasses_rls: true }],
    });
    const result = await checkDatabaseRole(pool, AbortSignal.timeout(1_000));
    expect(result.ok).toBe(false);
  });

  it('throws on a result it does not understand', async () => {
    await expect(
      checkDatabaseRole(aPoolReturning({ rows: [] }), AbortSignal.timeout(1_000)),
    ).rejects.toThrow('exactly one row');
    await expect(
      checkDatabaseRole(
        aPoolReturning({ rows: [{ role: 'x', is_superuser: 'no', bypasses_rls: false }] }),
        AbortSignal.timeout(1_000),
      ),
    ).rejects.toThrow('is_superuser to be a boolean');
  });
});
