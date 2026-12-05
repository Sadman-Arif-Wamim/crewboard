import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parseMigrationFiles, pendingMigrations, type Migration } from './plan.ts';

const create = 'CREATE TABLE tickets (id uuid PRIMARY KEY);';

function parsedOk(files: readonly { fileName: string; sql: string }[]): readonly Migration[] {
  const result = parseMigrationFiles(files);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('parseMigrationFiles', () => {
  it('orders migrations by number, whatever order the files were listed in', () => {
    const migrations = parsedOk([
      { fileName: '0002_add_labels.sql', sql: 'ALTER TABLE tickets ADD COLUMN labels text[];' },
      { fileName: '0001_create_tickets.sql', sql: create },
    ]);
    expect(migrations.map((m) => [m.version, m.name, m.phase])).toEqual([
      [1, 'create_tickets', 'expand'],
      [2, 'add_labels', 'expand'],
    ]);
  });

  it('records the SHA-256 of each file', () => {
    const [migration] = parsedOk([{ fileName: '0001_create_tickets.sql', sql: 'SELECT 1;' }]);
    expect(migration?.checksum).toBe(
      '17db4fd369edb9244b9f91d9aeed145c3d04ad8ba6e95d06247f07a63527d11a',
    );
  });

  it.each([
    ['no number', 'create_tickets.sql'],
    ['three digits', '001_create_tickets.sql'],
    ['uppercase', '0001_Create_Tickets.sql'],
    ['a hyphen', '0001_create-tickets.sql'],
    ['an unknown suffix', '0001_create_tickets.expand.sql'],
  ])('rejects a file name with %s', (_label, fileName) => {
    expect(parseMigrationFiles([{ fileName, sql: create }])).toMatchObject({
      ok: false,
      error: { code: 'InvalidMigrationFiles' },
    });
  });

  it('rejects a gap in the numbering', () => {
    const result = parseMigrationFiles([
      { fileName: '0001_a.sql', sql: create },
      { fileName: '0003_c.sql', sql: create },
    ]);
    expect(result).toMatchObject({
      ok: false,
      error: {
        problems: [
          'expected migration 0002, found 0003: numbers start at 0001 with no gaps or repeats',
        ],
      },
    });
  });

  it('rejects two migrations with the same number', () => {
    const result = parseMigrationFiles([
      { fileName: '0001_a.sql', sql: create },
      { fileName: '0001_b.sql', sql: create },
    ]);
    expect(result.ok).toBe(false);
  });

  it('rejects numbering that does not start at 0001', () => {
    expect(parseMigrationFiles([{ fileName: '0002_a.sql', sql: create }]).ok).toBe(false);
  });

  it.each([
    ['DROP TABLE tickets;', 'drops an object'],
    ['ALTER TABLE tickets DROP COLUMN labels;', 'drops a column'],
    ['ALTER TABLE tickets RENAME COLUMN labels TO tags;', 'renames something'],
    ['ALTER TABLE tickets RENAME TO issues;', 'renames something'],
    ['ALTER TABLE tickets ALTER COLUMN title TYPE varchar(80);', 'changes a column type'],
    ['ALTER TABLE tickets ALTER title SET DATA TYPE varchar(80);', 'changes a column type'],
    ['ALTER TABLE tickets ALTER COLUMN title SET NOT NULL;', 'makes a column NOT NULL'],
    ['truncate tickets;', 'truncates a table'],
    ['drop view open_tickets;', 'drops an object'],
  ])('rejects an expand migration that runs %s', (sql, what) => {
    const result = parseMigrationFiles([{ fileName: '0001_change.sql', sql }]);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      expect(result.error.problems.join()).toContain(what);
    }
  });

  it('allows contract statements in a .contract.sql migration', () => {
    const [migration] = parsedOk([
      {
        fileName: '0001_drop_legacy_title.contract.sql',
        sql: 'ALTER TABLE tickets DROP COLUMN legacy_title;',
      },
    ]);
    expect(migration).toMatchObject({ name: 'drop_legacy_title', phase: 'contract' });
  });

  it('ignores contract words in comments', () => {
    const sql = `-- We never DROP COLUMN here.\n/* nor RENAME\n anything */\n${create}`;
    expect(parseMigrationFiles([{ fileName: '0001_a.sql', sql }]).ok).toBe(true);
  });

  it('accepts the migrations that ship with the package', async () => {
    const directory = new URL('../../migrations/', import.meta.url);
    const names = (await readdir(directory)).filter((name) => name.endsWith('.sql'));
    const files = await Promise.all(
      names.map(async (fileName) => ({
        fileName,
        sql: await readFile(new URL(fileName, directory), 'utf8'),
      })),
    );
    expect(parseMigrationFiles(files)).toMatchObject({ ok: true });
  });
});

describe('pendingMigrations', () => {
  const migrations = parsedOk([
    { fileName: '0001_a.sql', sql: create },
    { fileName: '0002_b.sql', sql: 'CREATE INDEX ON tickets (id);' },
  ]);
  const [first, second] = migrations;
  if (first === undefined || second === undefined) {
    throw new Error('Expected two migrations.');
  }

  it('returns every migration for an empty database', () => {
    expect(pendingMigrations(migrations, [])).toEqual({ ok: true, value: migrations });
  });

  it('skips migrations already applied', () => {
    expect(pendingMigrations(migrations, [{ version: 1, checksum: first.checksum }])).toEqual({
      ok: true,
      value: [second],
    });
  });

  it('returns nothing when the database is up to date', () => {
    const applied = migrations.map((m) => ({ version: m.version, checksum: m.checksum }));
    expect(pendingMigrations(migrations, applied)).toEqual({ ok: true, value: [] });
  });

  it('refuses a migration that changed after it was applied', () => {
    expect(pendingMigrations(migrations, [{ version: 1, checksum: 'f'.repeat(64) }])).toMatchObject(
      {
        ok: false,
        error: {
          code: 'MigrationDrift',
          problems: ['migration 0001 changed after it was applied'],
        },
      },
    );
  });

  it('refuses a recorded migration whose file is missing', () => {
    expect(pendingMigrations(migrations, [{ version: 3, checksum: 'f'.repeat(64) }])).toMatchObject(
      {
        ok: false,
        error: { problems: ['migration 0003 was applied but its file is missing'] },
      },
    );
  });
});
