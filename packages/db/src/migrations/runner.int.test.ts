import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { migrate } from './runner.ts';

let postgres: TestPostgres;
const directories: string[] = [];

beforeAll(async () => {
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

describe('migrate against Postgres', () => {
  it('records every migration with its checksum', async () => {
    const recorded = await postgres.owner.query<{
      version: number;
      name: string;
      checksum: string;
    }>('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    expect(recorded.rows).toEqual([
      {
        version: 1,
        name: 'foundation',
        checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      },
      {
        version: 2,
        name: 'idempotency_records',
        checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      },
    ]);
  });

  it('creates every table of the migrations', async () => {
    const tables = await postgres.owner.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    expect(tables.rows.map((row) => row.tablename)).toEqual([
      'events',
      'idempotency_keys',
      'idempotency_records',
      'memberships',
      'org_event_heads',
      'organizations',
      'outbox',
      'projects',
      'schema_migrations',
      'users',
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
    expect(appliedVersions).toEqual([1, 2]);
    const count = await pool.query<{ count: string }>('SELECT count(*) FROM schema_migrations');
    expect(count.rows[0]?.count).toBe('2');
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

  it('refuses invalid migration files before connecting', async () => {
    const directory = await aMigrationsFolder({ '0001_drop_notes.sql': 'DROP TABLE notes;' });
    await expect(
      migrate({ pool: postgres.owner, signal: signal(), directory }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'InvalidMigrationFiles' },
    });
  });
});
