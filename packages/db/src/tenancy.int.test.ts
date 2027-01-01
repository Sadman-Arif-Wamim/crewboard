import { parseInviteTokenHash } from '@crewboard/domain';
import type { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from './events/event-store.ts';
import { checkDatabaseRole } from './role-check.ts';
import { testCatalogue } from './test-support/catalogue.ts';
import { aPopulatedOrganization, anInvite, aUser } from './test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from './test-support/postgres.ts';
import {
  queryRunnerOf,
  withInviteTransaction,
  withOrgTransaction,
  withUserTransaction,
} from './transaction.ts';

const clock = createManualClock({ startEpochMs: 1_796_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(4));
const events = createEventStore({ clock, ids, catalogue: testCatalogue });

/** Every organization-scoped table and the column that names the organization. */
const scopedTables = [
  ['organizations', 'id'],
  ['memberships', 'org_id'],
  ['former_members', 'org_id'],
  ['invites', 'org_id'],
  ['projects', 'org_id'],
  ['project_repositories', 'org_id'],
  ['project_imports', 'org_id'],
  ['project_summaries', 'org_id'],
  ['tickets', 'org_id'],
  ['ticket_blockers', 'org_id'],
  ['project_labels', 'org_id'],
  ['ticket_labels', 'org_id'],
  ['ticket_merges', 'org_id'],
  ['ticket_reviews', 'org_id'],
  ['briefs', 'org_id'],
  ['plan_proposals', 'org_id'],
  ['org_event_heads', 'org_id'],
  ['events', 'org_id'],
  ['outbox', 'org_id'],
  ['idempotency_records', 'org_id'],
  ['agent_profiles', 'org_id'],
  ['runners', 'org_id'],
  ['runner_pairings', 'org_id'],
  ['stage_jobs', 'org_id'],
  ['stage_job_progress', 'org_id'],
  ['stage_job_artifacts', 'org_id'],
  ['stage_job_review_requests', 'org_id'],
] as const;

let postgres: TestPostgres;
let orgA: OrgId;
let orgB: OrgId;
/** The owners aPopulatedOrganization made for orgA and orgB. */
let ownerA: UserId;
let ownerB: UserId;
/** A member of both organizations, so a co-member of ownerA and of ownerB. */
let memberOfBoth: UserId;
/** A person who belongs to no organization. */
let loner: UserId;

const options = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(10_000) });

async function anEventIn(orgId: OrgId): Promise<void> {
  await withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const appended = await events.append(transaction, {
        type: 'example.recorded',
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
  ({ orgId: orgA, userId: ownerA } = await aPopulatedOrganization(postgres.owner, ids));
  ({ orgId: orgB, userId: ownerB } = await aPopulatedOrganization(postgres.owner, ids));
  memberOfBoth = await aUser(postgres.owner, ids);
  loner = await aUser(postgres.owner, ids);
  for (const orgId of [orgA, orgB]) {
    await postgres.owner.query(
      "INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')",
      [orgId, memberOfBoth],
    );
  }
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
          'INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)',
          [ids.next(), orgB, 'SNEAKY', 'Sneaky Project'],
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

/** The organization-scoped tables other than the two the person policies open. */
const tablesClosedToPeople = scopedTables.filter(
  ([table]) => table !== 'organizations' && table !== 'memberships',
);

function asPerson(
  userId: UserId | undefined,
  sql: string,
  values: readonly unknown[] = [],
): Promise<readonly unknown[]> {
  return withUserTransaction(
    postgres.app,
    userId,
    async (runner) => (await runner.query(sql, values)).rows,
    options(),
  );
}

/** Exactly these rows, in any order. */
async function expectRowsInAnyOrder(
  rows: Promise<readonly unknown[]>,
  expected: readonly unknown[],
): Promise<void> {
  const actual = await rows;
  expect(actual).toHaveLength(expected.length);
  expect(actual).toEqual(expect.arrayContaining([...expected]));
}

describe('row-level security for a signed-in person, before they choose an organization', () => {
  // The one on invites also asks for the hash of the invite's token, which a person never sets.
  it('opens only SELECT policies, on memberships and organizations', async () => {
    const policies = await postgres.owner.query(`
      SELECT tablename AS table, policyname AS policy, cmd
      FROM pg_policies
      WHERE schemaname = 'public'
        AND (coalesce(qual, '') || coalesce(with_check, '')) LIKE '%crewboard_current_user_id%'
      ORDER BY tablename`);
    expect(policies.rows).toEqual([
      { table: 'invites', policy: 'invites_of_current_token', cmd: 'SELECT' },
      { table: 'memberships', policy: 'memberships_of_current_user', cmd: 'SELECT' },
      { table: 'organizations', policy: 'organizations_of_current_user', cmd: 'SELECT' },
    ]);
  });

  it('shows a person only their own memberships, never a co-member’s', async () => {
    const sql = 'SELECT org_id AS org, user_id AS person FROM memberships';
    expect(await asPerson(ownerA, sql)).toEqual([{ org: orgA, person: ownerA }]);
    expect(await asPerson(ownerB, sql)).toEqual([{ org: orgB, person: ownerB }]);
    await expectRowsInAnyOrder(asPerson(memberOfBoth, sql), [
      { org: orgA, person: memberOfBoth },
      { org: orgB, person: memberOfBoth },
    ]);
    expect(await asPerson(loner, sql)).toEqual([]);
  });

  it('shows a person only the organizations they belong to', async () => {
    const sql = 'SELECT id AS org FROM organizations';
    expect(await asPerson(ownerA, sql)).toEqual([{ org: orgA }]);
    expect(await asPerson(ownerB, sql)).toEqual([{ org: orgB }]);
    await expectRowsInAnyOrder(asPerson(memberOfBoth, sql), [{ org: orgA }, { org: orgB }]);
    expect(await asPerson(loner, sql)).toEqual([]);
  });

  it.each(tablesClosedToPeople)(
    'shows a member of every organization nothing in %s',
    async (table) => {
      expect(await asPerson(memberOfBoth, `SELECT * FROM ${table}`)).toEqual([]);
    },
  );

  it.each(scopedTables)('shows nothing in %s when the person is unset', async (table) => {
    expect(await asPerson(undefined, `SELECT * FROM ${table}`)).toEqual([]);
  });

  it('lets a person add no membership, not even their own', async () => {
    const insert = asPerson(
      ownerA,
      "INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'admin')",
      [orgB, ownerA],
    );
    await expect(insert).rejects.toMatchObject({ code: '42501' });
  });

  it('lets a person change or remove neither their memberships nor their organizations', async () => {
    const roleOfOwnerA = async (): Promise<readonly unknown[]> => {
      const found = await postgres.owner.query(
        'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
        [orgA, ownerA],
      );
      const rows: readonly unknown[] = found.rows;
      return rows;
    };
    const before = await roleOfOwnerA();
    // The update below must ask for a change, or an unchanged role would prove nothing.
    expect(before).toHaveLength(1);
    expect(before).not.toEqual([{ role: 'member' }]);

    expect(
      await asPerson(
        ownerA,
        "UPDATE memberships SET role = 'member' WHERE user_id = $1 RETURNING org_id",
        [ownerA],
      ),
    ).toEqual([]);
    expect(
      await asPerson(ownerA, 'DELETE FROM memberships WHERE user_id = $1 RETURNING org_id', [
        ownerA,
      ]),
    ).toEqual([]);
    expect(
      await asPerson(
        ownerA,
        "UPDATE organizations SET name = 'Renamed' WHERE id = $1 RETURNING id",
        [orgA],
      ),
    ).toEqual([]);
    expect(await roleOfOwnerA()).toEqual(before);
  });

  it('adds nothing inside an organization transaction, which never sets the person', async () => {
    const seen = await withOrgTransaction(
      postgres.app,
      orgB,
      async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const person = await runner.query('SELECT crewboard_current_user_id() AS person', []);
        expect(person.rows).toEqual([{ person: null }]);
        return (await runner.query('SELECT org_id AS org FROM memberships', [])).rows;
      },
      options(),
    );
    expect(seen).toHaveLength(2);
    expect(seen).toEqual(seen.map(() => ({ org: orgB })));
  });

  it('forgets the person when the transaction ends', async () => {
    const pool = postgres.appPool(1);
    await withUserTransaction(pool, ownerA, () => Promise.resolve(), options());
    const after = await pool.query('SELECT crewboard_current_user_id() AS person');
    expect(after.rows).toEqual([{ person: null }]);
    expect((await pool.query('SELECT * FROM memberships')).rows).toEqual([]);
  });
});

describe('row-level security for whoever has an invite’s link', () => {
  type Invited = Awaited<ReturnType<typeof anInvite>>;
  let invited: Invited;

  beforeAll(async () => {
    invited = await anInvite(postgres.owner, ids, { orgId: orgA, createdBy: ownerA });
  });

  function withHash(
    hash: Uint8Array,
    sql: string,
    { userId, values = [] }: { userId?: UserId; values?: readonly unknown[] } = {},
  ): Promise<readonly unknown[]> {
    const tokenHash = parseInviteTokenHash(new Uint8Array(hash));
    if (tokenHash === undefined) {
      throw new Error('Expected the hash of a token.');
    }
    return withInviteTransaction(
      postgres.app,
      { tokenHash, userId },
      async (runner) => (await runner.query(sql, values)).rows,
      options(),
    );
  }

  it('opens only SELECT policies, and only on invites and organizations', async () => {
    const policies = await postgres.owner.query(`
      SELECT tablename AS table, policyname AS policy, cmd
      FROM pg_policies
      WHERE schemaname = 'public'
        AND (coalesce(qual, '') || coalesce(with_check, ''))
          LIKE '%crewboard_current_invite_token_hash%'
      ORDER BY tablename`);
    expect(policies.rows).toEqual([
      { table: 'invites', policy: 'invites_of_current_token', cmd: 'SELECT' },
      { table: 'organizations', policy: 'organizations_of_current_invite', cmd: 'SELECT' },
    ]);
  });

  it('shows the one invite and its organization, though both have more', async () => {
    expect(await withHash(invited.tokenHash, 'SELECT id FROM invites')).toEqual([
      { id: invited.id },
    ]);
    expect(await withHash(invited.tokenHash, 'SELECT id FROM organizations')).toEqual([
      { id: orgA },
    ]);
  });

  it.each(scopedTables.filter(([table]) => table !== 'invites' && table !== 'organizations'))(
    'shows nothing in %s',
    async (table) => {
      expect(await withHash(invited.tokenHash, `SELECT * FROM ${table}`)).toEqual([]);
    },
  );

  it.each(['invites', 'organizations'])(
    'shows nothing in %s to another hash, or to the token in its place',
    async (table) => {
      for (const hash of [new Uint8Array(32).fill(7), invited.token]) {
        expect(await withHash(hash, `SELECT * FROM ${table}`)).toEqual([]);
      }
    },
  );

  it('shows a used invite only to whoever used it, and a revoked one to nobody', async () => {
    const used = await anInvite(postgres.owner, ids, { orgId: orgA, createdBy: ownerA });
    const revoked = await anInvite(postgres.owner, ids, { orgId: orgA, createdBy: ownerA });
    await postgres.owner.query('UPDATE invites SET used_by = $2, used_at = now() WHERE id = $1', [
      used.id,
      loner,
    ]);
    await postgres.owner.query(
      'UPDATE invites SET revoked_by = $2, revoked_at = now() WHERE id = $1',
      [revoked.id, ownerA],
    );
    for (const table of ['invites', 'organizations']) {
      const sql = `SELECT id FROM ${table}`;
      expect(await withHash(used.tokenHash, sql), table).toEqual([]);
      expect(await withHash(revoked.tokenHash, sql), table).toEqual([]);
      expect(await withHash(used.tokenHash, sql, { userId: loner }), table).toHaveLength(1);
      expect(await withHash(revoked.tokenHash, sql, { userId: loner }), table).toEqual([]);
    }
  });

  it('lets nobody write through it', async () => {
    const values = [invited.id];
    const change = withHash(
      invited.tokenHash,
      'UPDATE invites SET revoked_at = now() WHERE id = $1',
      {
        values,
      },
    );
    // The transaction is read-only, and no policy would let the row be changed either.
    await expect(change).rejects.toMatchObject({ code: '25006' });
  });

  it('forgets the hash when the transaction ends', async () => {
    const pool = postgres.appPool(1);
    const tokenHash = parseInviteTokenHash(new Uint8Array(invited.tokenHash));
    if (tokenHash === undefined) {
      throw new Error('Expected the hash of a token.');
    }
    const as = { tokenHash, userId: undefined };
    await withInviteTransaction(pool, as, () => Promise.resolve(), options());
    const after = await pool.query('SELECT crewboard_current_invite_token_hash() AS hash');
    expect(after.rows).toEqual([{ hash: null }]);
    expect((await pool.query('SELECT * FROM invites')).rows).toEqual([]);
  });
});
