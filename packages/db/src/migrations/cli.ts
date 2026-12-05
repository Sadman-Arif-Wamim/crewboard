// Applies pending migrations: `pnpm --filter @crewboard/db migrate`. Connects with
// CREWBOARD_MIGRATION_DATABASE_URL, a role that owns the schema; the application's own role,
// crewboard_app, cannot create tables.
import { createPool } from '../pool.ts';
import { migrate } from './runner.ts';

const connectionString = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (connectionString === undefined || connectionString === '') {
  process.stderr.write(
    'Set CREWBOARD_MIGRATION_DATABASE_URL to a postgres:// URL for the role that owns the schema.\n',
  );
  process.exit(1);
}

const pool = createPool({
  connectionString,
  applicationName: 'crewboard-migrate',
  maxConnections: 1,
  onIdleConnectionError: (error) => {
    process.stderr.write(`An idle database connection failed: ${error.message}\n`);
  },
});

try {
  const result = await migrate({ pool, signal: AbortSignal.timeout(10 * 60_000) });
  if (!result.ok) {
    process.stderr.write(`${result.error.message}\n`);
    process.exitCode = 1;
  } else if (result.value.length === 0) {
    process.stdout.write('The database is up to date.\n');
  } else {
    for (const migration of result.value) {
      process.stdout.write(
        `Applied ${String(migration.version).padStart(4, '0')}_${migration.name} (${migration.phase}).\n`,
      );
    }
  }
} finally {
  await pool.end();
}
