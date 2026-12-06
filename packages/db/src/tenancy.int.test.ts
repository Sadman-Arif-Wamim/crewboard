import type { OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from './events/event-store.ts';
import { checkDatabaseRole } from './role-check.ts';
import { aPopulatedOrganization } from './test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from './test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from './transaction.ts';

const clock = createManualClock({ startEpochMs: 1_796_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(4));
const events = createEventStore({ clock, ids });

/** Every organization-scoped table and the column that names the organization. */
const scopedTables = [
  ['organizations', 'id'],
  ['memberships', 'org_id'],
  ['projects', 'org_id'],
  ['org_event_heads', 'org_id'],
  ['events', 'org_id'],
  ['outbox', 'org_id'],
  ['idempotency_keys', 'org_id'],
  ['idempotency_records', 'org_id'],
] as const;

let postgres: TestPostgres;
let orgA: OrgId;
let orgB: OrgId;

const options = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(10_000) });

async function anEventIn(orgId: OrgId): Promise<void> {
  await withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const appended = await events.append(transaction, {
        type: 'organization.created',
        version: 1,
        actor: { kind: 'system', component: 'test' },
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        payload: {},
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
    },
    options(),
  );
}

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  orgA = (await aPopulatedOrganization(postgres.owner, ids)).orgId;
  orgB = (await aPopulatedOrganization(postgres.owner, ids)).orgId;
  await anEventIn(orgA);
  await anEventIn(orgB);
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

describe('the application role', () => {
  it('is one that row-level security applies to', async () => {
    await expect(checkDatabaseRole(postgres.app, AbortSignal.timeout(5_000))).resolves.toEqual({
      ok: true,
      value: 'crewboard_app',
    });
  });

  it('is told apart from a superuser, which the server refuses to run as', async () => {
    await expect(
      checkDatabaseRole(postgres.owner, AbortSignal.timeout(5_000)),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'UnsafeDatabaseRole',
        role: 'crewboard_owner',
        bypasses: expect.arrayContaining(['superuser']) as unknown,
      },
    });
  });

  it('owns no table, so it can never be exempt as an owner', async () => {
    const owned = await postgres.owner.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = 'crewboard_app'",
    );
    expect(owned.rows).toEqual([]);
  });
});

describe('row-level security', () => {
  it('is enabled, forced and has a policy on exactly the organization-scoped tables', async () => {
    const result = await postgres.owner.query<{ table: string }>(`
      SELECT c.relname AS table
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND c.relrowsecurity AND c.relforcerowsecurity
        AND EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = c.oid)
      ORDER BY c.relname`);
    expect(result.rows.map((row) => row.table)).toEqual(
      scopedTables.map(([table]) => table).sort(),
    );
  });

  it('gives every table with an org_id column row-level security', async () => {
    const unprotected = await postgres.owner.query(`
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    expect(unprotected.rows).toEqual([]);
  });

  it.each(scopedTables)('shows an organization only its own %s rows', async (table, column) => {
    const seen = await withOrgTransaction(
      postgres.app,
      orgA,
      async (transaction) =>
        (await queryRunnerOf(transaction).query(`SELECT ${column} AS org FROM ${table}`, [])).rows,
      options(),
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(() => ({ org: orgA })));
  });

  it.each(scopedTables)('shows nothing in %s when no organization is set', async (table) => {
    const rows = await postgres.app.query(`SELECT * FROM ${table}`);
    expect(rows.rows).toEqual([]);
  });

  it('refuses to write a row for another organization', async () => {
    const insert = withOrgTransaction(
      postgres.app,
      orgA,
      (transaction) =>
        queryRunnerOf(transaction).query(
          'INSERT INTO projects (id, org_id, name) VALUES ($1, $2, $3)',
          [ids.next(), orgB, 'Sneaky Project'],
        ),
      options(),
    );
    await expect(insert).rejects.toMatchObject({ code: '42501' });
  });

  it("cannot change another organization's rows", async () => {
    const updated = await withOrgTransaction(
      postgres.app,
      orgA,
      async (transaction) =>
        (
          await queryRunnerOf(transaction).query(
            "UPDATE projects SET name = 'Renamed' WHERE org_id = $1 RETURNING id",
            [orgB],
          )
        ).rows,
      options(),
    );
    expect(updated).toEqual([]);
  });

  it('forgets the organization when the transaction ends', async () => {
    const pool = postgres.appPool(1);
    await withOrgTransaction(pool, orgA, () => Promise.resolve(), options());
    const after = await pool.query('SELECT crewboard_current_org_id() AS org');
    expect(after.rows).toEqual([{ org: null }]);
  });

  it('leaves users global, readable without an organization', async () => {
    const users = await postgres.app.query('SELECT id FROM users');
    expect(users.rows.length).toBeGreaterThanOrEqual(2);
  });
});
