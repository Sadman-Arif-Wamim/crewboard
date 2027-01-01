import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { systemIdGenerator as ids } from '@crewboard/kernel/system';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anOrganization, aReadyProject, aTicket, aUser } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import type { DatabasePool } from '../pool.ts';
import { parseMigrationFiles, type Migration } from './plan.ts';
import { migrate, migrationsDirectory } from './runner.ts';

let postgres: TestPostgres;
const directories: string[] = [];
/** The repository's migrations, read from disk, so a new migration needs no edit here. */
let migrations: readonly Migration[];

async function repositoryMigrations(): Promise<readonly Migration[]> {
  const names = (await readdir(migrationsDirectory)).filter((name) => name.endsWith('.sql'));
  const files = await Promise.all(
    names.map(async (fileName) => ({
      fileName,
      sql: await readFile(new URL(fileName, migrationsDirectory), 'utf8'),
    })),
  );
  const parsed = parseMigrationFiles(files);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

beforeAll(async () => {
  migrations = await repositoryMigrations();
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  await postgres.stop();
});

/** A folder holding the given migration files. */
async function aMigrationsFolder(files: Readonly<Record<string, string>>): Promise<URL> {
  const directory = await mkdtemp(join(tmpdir(), 'crewboard-migrations-'));
  directories.push(directory);
  await Promise.all(
    Object.entries(files).map(([name, sql]) => writeFile(join(directory, name), sql, 'utf8')),
  );
  return pathToFileURL(`${directory}/`);
}

const signal = (): AbortSignal => AbortSignal.timeout(30_000);

/** The migration's file name, rebuilt from what parseMigrationFiles read out of it. */
function fileNameOf(migration: Migration): string {
  const suffix =
    migration.phase === 'contract'
      ? '.contract'
      : migration.outsideTransaction === undefined
        ? ''
        : '.no-transaction';
  return `${String(migration.version).padStart(4, '0')}_${migration.name}${suffix}.sql`;
}

/** The contract migration that drops idempotency_keys. */
const dropVersion = 4;
/** The migration that numbers tickets. */
const ticketNumbersVersion = 39;
/** The contract migration that makes owners admins. */
const dropOwnerVersion = 44;
const orgId = '00000000-0000-4000-8000-000000000001';
const principalId = '00000000-0000-4000-8000-000000000002';

describe('migrate against Postgres', () => {
  it('records every migration with its checksum', async () => {
    const recorded = await postgres.owner.query<{
      version: number;
      name: string;
      checksum: string;
    }>('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    expect(migrations.length).toBeGreaterThan(0);
    expect(recorded.rows).toEqual(
      migrations.map(({ version, name, checksum }) => ({ version, name, checksum })),
    );
  });

  it('creates every table of the migrations', async () => {
    const tables = await postgres.owner.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    expect(tables.rows.map((row) => row.tablename)).toEqual([
      'agent_profiles',
      'briefs',
      'events',
      'former_members',
      'idempotency_records',
      'invites',
      'memberships',
      'org_event_heads',
      'organizations',
      'outbox',
      'passkey_credentials',
      'plan_proposals',
      'project_imports',
      'project_labels',
      'project_repositories',
      'project_summaries',
      'projects',
      'runner_pairings',
      'runners',
      'schema_migrations',
      'sessions',
      'stage_job_artifacts',
      'stage_job_progress',
      'stage_job_review_requests',
      'stage_jobs',
      'ticket_blockers',
      'ticket_labels',
      'ticket_merges',
      'ticket_reviews',
      'tickets',
      'users',
      'webauthn_challenges',
    ]);
  });

  it('applies nothing when the database is up to date', async () => {
    await expect(migrate({ pool: postgres.owner, signal: signal() })).resolves.toEqual({
      ok: true,
      value: [],
    });
  });

  it('applies each migration once when two runners start together', async () => {
    const pool = await postgres.createDatabase('concurrent_runners');
    const [first, second] = await Promise.all([
      migrate({ pool, signal: signal() }),
      migrate({ pool, signal: signal() }),
    ]);
    const appliedVersions = [first, second].flatMap((result) =>
      result.ok ? result.value.map((migration) => migration.version) : [],
    );
    expect(appliedVersions).toEqual(migrations.map((migration) => migration.version));
    const count = await pool.query<{ count: string }>('SELECT count(*) FROM schema_migrations');
    expect(count.rows[0]?.count).toBe(String(migrations.length));
  });

  it('refuses to run when an applied migration has changed, and applies nothing', async () => {
    const pool = await postgres.createDatabase('changed_migration');
    const original = await aMigrationsFolder({
      '0001_create_notes.sql': 'CREATE TABLE notes (id int);',
    });
    expect((await migrate({ pool, signal: signal(), directory: original })).ok).toBe(true);

    const edited = await aMigrationsFolder({
      '0001_create_notes.sql': 'CREATE TABLE notes (id bigint);',
      '0002_create_tags.sql': 'CREATE TABLE tags (id int);',
    });
    await expect(migrate({ pool, signal: signal(), directory: edited })).resolves.toMatchObject({
      ok: false,
      error: { code: 'MigrationDrift', problems: ['migration 0001 changed after it was applied'] },
    });
    const tags = await pool.query("SELECT to_regclass('tags') AS tags");
    expect(tags.rows[0]).toEqual({ tags: null });
  });

  it('rolls back a failing migration and keeps the ones before it', async () => {
    const pool = await postgres.createDatabase('failing_migration');
    const directory = await aMigrationsFolder({
      '0001_create_notes.sql': 'CREATE TABLE notes (id int);',
      '0002_broken.sql': 'CREATE TABLE half_done (id int);\nSELECT * FROM no_such_table;',
    });
    await expect(migrate({ pool, signal: signal(), directory })).rejects.toThrow(
      'Migration 0002_broken failed.',
    );
    const state = await pool.query(
      "SELECT to_regclass('notes') IS NOT NULL AS notes, to_regclass('half_done') IS NOT NULL AS half_done",
    );
    expect(state.rows[0]).toEqual({ notes: true, half_done: false });
    const recorded = await pool.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(recorded.rows).toEqual([{ version: 1 }]);
  });

  it('drops idempotency_keys from a database that holds rows, keeping idempotency_records', async () => {
    const pool = await postgres.createDatabase('drop_idempotency_keys');
    const beforeDrop = await aMigrationsFolder(
      Object.fromEntries(
        migrations
          .filter((migration) => migration.version < dropVersion)
          .map((migration) => [fileNameOf(migration), migration.sql]),
      ),
    );
    expect((await migrate({ pool, signal: signal(), directory: beforeDrop })).ok).toBe(true);
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Example Org')", [orgId]);
    await pool.query(
      `INSERT INTO idempotency_keys (org_id, key, request_fingerprint, expires_at)
       VALUES ($1, 'example-idempotency-key', $2, now() + interval '1 day')`,
      [orgId, Buffer.alloc(32, 1)],
    );
    await pool.query(
      `INSERT INTO idempotency_records (
         org_id, principal_kind, principal_id, key, request_fingerprint,
         response_status, created_at, expires_at
       )
       VALUES ($1, 'user', $2, 'example-idempotency-key', $3, 204, now(), now() + interval '1 day')`,
      [orgId, principalId, Buffer.alloc(32, 1)],
    );

    const applied = await migrate({ pool, signal: signal() });

    expect(applied.ok && applied.value.map((migration) => migration.version)).toEqual(
      migrations
        .filter((migration) => migration.version >= dropVersion)
        .map((migration) => migration.version),
    );
    const leftovers = await pool.query(`
      SELECT
        to_regclass('public.idempotency_keys') AS "table",
        to_regclass('public.idempotency_keys_expires_at_idx') AS "index",
        (SELECT count(*)::int FROM pg_policies
          WHERE policyname = 'idempotency_keys_isolation') AS policies,
        (SELECT count(*)::int FROM information_schema.role_table_grants
          WHERE table_name = 'idempotency_keys') AS grants`);
    expect(leftovers.rows).toEqual([{ table: null, index: null, policies: 0, grants: 0 }]);
    const records = await pool.query('SELECT org_id AS org FROM idempotency_records');
    expect(records.rows).toEqual([{ org: orgId }]);
  });

  it('numbers the tickets there are in the order they were created, then by ID', async () => {
    const pool = await postgres.createDatabase('number_tickets');
    const beforeNumbers = await aMigrationsFolder(
      Object.fromEntries(
        migrations
          .filter((migration) => migration.version < ticketNumbersVersion)
          .map((migration) => [fileNameOf(migration), migration.sql]),
      ),
    );
    expect((await migrate({ pool, signal: signal(), directory: beforeNumbers })).ok).toBe(true);
    const org = await anOrganization(pool, ids);
    const [projectId, otherProjectId] = [
      await aReadyProject(pool, ids, org, 'ONE'),
      await aReadyProject(pool, ids, org, 'TWO'),
    ];
    const at = 1_800_000_000_000;
    const add = (createdAtEpochMs: number, project = projectId) =>
      aTicket(pool, ids, { orgId: org, projectId: project, createdAtEpochMs });
    // The newest is inserted first, and three share a moment.
    const newest = await add(at + 2_000);
    const other = await add(at + 1_000, otherProjectId);
    const together = [await add(at + 1_000), await add(at + 1_000), await add(at + 1_000)];
    const oldest = await add(at);

    expect(await migrate({ pool, signal: signal() })).toMatchObject({ ok: true });

    const numbers = async (project: string) => {
      const found = await pool.query<{ id: string; number: number }>(
        'SELECT id, number FROM tickets WHERE project_id = $1 ORDER BY number',
        [project],
      );
      return found.rows.map(({ id, number }) => [number, id]);
    };
    const inOrder = [oldest, ...together.toSorted(), newest];
    expect(await numbers(projectId)).toEqual(inOrder.map((id, index) => [index + 1, id]));
    expect(await numbers(otherProjectId)).toEqual([[1, other]]);
    // The seed's INSERT names no number, as the release before does not.
    const next = await add(at);
    expect((await numbers(projectId)).at(-1)).toEqual([6, next]);
  });

  it('numbers a ticket the release before was adding while the migration ran', async () => {
    const pool = await postgres.createDatabase('number_tickets_busy');
    const beforeNumbers = await aMigrationsFolder(
      Object.fromEntries(
        migrations
          .filter((migration) => migration.version < ticketNumbersVersion)
          .map((migration) => [fileNameOf(migration), migration.sql]),
      ),
    );
    expect((await migrate({ pool, signal: signal(), directory: beforeNumbers })).ok).toBe(true);
    const org = await anOrganization(pool, ids);
    const projectId = await aReadyProject(pool, ids, org);
    // The migration waits for this transaction, and the second insert for the migration.
    const open = await pool.connect();
    try {
      await open.query('BEGIN');
      await open.query('LOCK TABLE tickets IN ROW EXCLUSIVE MODE');
      const running = migrate({ pool, signal: signal(), lockTimeoutMs: 20_000 });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const waiting = aTicket(pool, ids, { orgId: org, projectId });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await open.query('COMMIT');
      expect(await running).toMatchObject({ ok: true });
      await waiting;
    } finally {
      open.release();
    }
    const found = await pool.query('SELECT number FROM tickets');
    expect(found.rows).toEqual([{ number: 1 }]);
  });

  it('makes owners admins, then refuses the role', async () => {
    const pool = await postgres.createDatabase('drop_owner');
    const withOwners = await aMigrationsFolder(
      Object.fromEntries(
        migrations
          .filter((migration) => migration.version < dropOwnerVersion)
          .map((migration) => [fileNameOf(migration), migration.sql]),
      ),
    );
    expect((await migrate({ pool, signal: signal(), directory: withOwners })).ok).toBe(true);
    const org = await anOrganization(pool, ids);
    // Raw SQL, since a test of the constraint: no builder writes the role sign-up once stored.
    const add = (userId: string, role: string) =>
      pool.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        org,
        userId,
        role,
      ]);
    const [owner, member] = [await aUser(pool, ids), await aUser(pool, ids)];
    await add(owner, 'owner');
    await add(member, 'member');

    expect(await migrate({ pool, signal: signal() })).toMatchObject({ ok: true });

    const roles = await pool.query<{ user_id: string; role: string }>(
      'SELECT user_id, role FROM memberships WHERE org_id = $1',
      [org],
    );
    expect(new Map(roles.rows.map((row) => [row.user_id, row.role]))).toEqual(
      new Map([
        [owner, 'admin'],
        [member, 'member'],
      ]),
    );
    await expect(add(await aUser(pool, ids), 'owner')).rejects.toMatchObject({
      constraint: 'memberships_role_check',
    });
  });

  it('refuses to make owners admins as a role that row-level security hides them from', async () => {
    const pool = await postgres.createDatabase('drop_owner_hidden');
    const withOwners = await aMigrationsFolder(
      Object.fromEntries(
        migrations
          .filter((migration) => migration.version < dropOwnerVersion)
          .map((migration) => [fileNameOf(migration), migration.sql]),
      ),
    );
    expect((await migrate({ pool, signal: signal(), directory: withOwners })).ok).toBe(true);
    const dropOwner = migrations.find((migration) => migration.version === dropOwnerVersion);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE ROLE example_table_owner NOSUPERUSER NOBYPASSRLS');
      await client.query('GRANT CREATE, USAGE ON SCHEMA public TO example_table_owner');
      await client.query('ALTER TABLE memberships OWNER TO example_table_owner');
      await client.query('SET LOCAL ROLE example_table_owner');
      await expect(client.query(dropOwner?.sql ?? '')).rejects.toThrow(
        /bypasses row-level security/,
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('refuses invalid migration files before connecting', async () => {
    const directory = await aMigrationsFolder({ '0001_drop_notes.sql': 'DROP TABLE notes;' });
    await expect(
      migrate({ pool: postgres.owner, signal: signal(), directory }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'InvalidMigrationFiles' },
    });
  });

  describe('a .no-transaction.sql migration', () => {
    const create = 'CREATE TABLE notes (id integer PRIMARY KEY, title text);';
    const index = 'CREATE INDEX CONCURRENTLY notes_title_idx ON notes (title);';

    async function indexState(pool: DatabasePool): Promise<boolean | undefined> {
      const result = await pool.query<{ indisvalid: boolean }>(
        "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.notes_title_idx')",
      );
      return result.rows[0] === undefined ? undefined : result.rows[0].indisvalid;
    }

    it('builds the index concurrently and records the migration', async () => {
      const pool = await postgres.createDatabase('concurrent_index');
      const directory = await aMigrationsFolder({
        '0001_create_notes.sql': create,
        '0002_notes_title_index.no-transaction.sql': index,
      });
      const result = await migrate({ pool, signal: signal(), directory });
      expect(result).toMatchObject({ ok: true });
      expect(await indexState(pool)).toBe(true);
      const recorded = await pool.query<{ version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(recorded.rows.map((row) => row.version)).toEqual([1, 2]);
    });

    it('runs while another session holds a transaction open on the table', async () => {
      const pool = await postgres.createDatabase('concurrent_index_busy');
      const directory = await aMigrationsFolder({
        '0001_create_notes.sql': create,
        '0002_notes_title_index.no-transaction.sql': index,
      });
      await migrate({
        pool,
        signal: signal(),
        directory: await aMigrationsFolder({ '0001_create_notes.sql': create }),
      });
      const busy = await pool.connect();
      try {
        await busy.query('BEGIN');
        await busy.query('INSERT INTO notes (id, title) VALUES (1, $1)', ['a']);
        // Waits for the open transaction, longer than the 5 s lock timeout a normal migration has.
        const running = migrate({ pool, signal: signal(), directory, lockTimeoutMs: 1_000 });
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        await busy.query('COMMIT');
        expect(await running).toMatchObject({ ok: true });
      } finally {
        busy.release();
      }
      expect(await indexState(pool)).toBe(true);
    });

    it('rebuilds an invalid index an earlier run left behind', async () => {
      const pool = await postgres.createDatabase('concurrent_index_retry');
      await pool.query(create);
      await pool.query("INSERT INTO notes (id, title) VALUES (1, 'a'), (2, 'a')");
      // A unique build that fails on duplicates leaves an invalid index, as a cut-short build does.
      await expect(
        pool.query('CREATE UNIQUE INDEX CONCURRENTLY notes_title_idx ON notes (title)'),
      ).rejects.toThrow();
      expect(await indexState(pool)).toBe(false);
      const directory = await aMigrationsFolder({
        '0001_create_notes.sql': 'SELECT 1;',
        '0002_notes_title_index.no-transaction.sql': index,
      });
      expect(await migrate({ pool, signal: signal(), directory })).toMatchObject({ ok: true });
      expect(await indexState(pool)).toBe(true);
    });

    it('does not drop a valid index that no record accounts for', async () => {
      const pool = await postgres.createDatabase('concurrent_index_unrecorded');
      await pool.query(create);
      await pool.query('CREATE INDEX notes_title_idx ON notes (title)');
      const directory = await aMigrationsFolder({
        '0001_create_notes.sql': 'SELECT 1;',
        '0002_notes_title_index.no-transaction.sql': index,
      });
      await expect(migrate({ pool, signal: signal(), directory })).rejects.toThrow(/failed/);
      expect(await indexState(pool)).toBe(true);
      const recorded = await pool.query<{ version: number }>(
        'SELECT version FROM schema_migrations',
      );
      expect(recorded.rows.map((row) => row.version)).toEqual([1]);
    });

    it('lets two runners start together without deadlocking', async () => {
      const pool = await postgres.createDatabase('concurrent_index_runners');
      const directory = await aMigrationsFolder({
        '0001_create_notes.sql': create,
        '0002_notes_title_index.no-transaction.sql': index,
      });
      const results = await Promise.all([
        migrate({ pool, signal: signal(), directory }),
        migrate({ pool, signal: signal(), directory }),
      ]);
      expect(results.map((result) => result.ok)).toEqual([true, true]);
      expect(await indexState(pool)).toBe(true);
    });
  });
});
