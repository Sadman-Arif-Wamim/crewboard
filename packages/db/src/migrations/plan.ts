import { createHash } from 'node:crypto';
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';

/** A migration file read from disk. */
export interface MigrationFile {
  readonly fileName: string;
  readonly sql: string;
}

/** Whether a migration only adds (expand) or removes and reshapes (contract). */
export type MigrationPhase = 'expand' | 'contract';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly phase: MigrationPhase;
  /**
   * Set for a `.no-transaction.sql` migration, which the runner sends on its own, outside any
   * transaction: the one statement is `CREATE INDEX CONCURRENTLY` of this index.
   */
  readonly outsideTransaction: { readonly indexName: string } | undefined;
  readonly sql: string;
  /** SHA-256 of the file's SQL, as hex. Recorded so a changed migration is caught. */
  readonly checksum: string;
}

/** A migration recorded in `schema_migrations`. */
export interface AppliedMigration {
  readonly version: number;
  readonly checksum: string;
}

/** The migration files themselves are wrong; nothing was applied. */
export interface InvalidMigrationFiles extends DomainError<'InvalidMigrationFiles'> {
  readonly problems: readonly string[];
}

/** The database's recorded history disagrees with the files; nothing was applied. */
export interface MigrationDrift extends DomainError<'MigrationDrift'> {
  readonly problems: readonly string[];
}

const fileNamePattern = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)(\.contract|\.no-transaction)?\.sql$/;

/** The one statement a `.no-transaction.sql` migration may hold. */
const concurrentIndexPattern =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+([a-z_][a-z0-9_]*)\s+ON\s/i;

/**
 * Statements that break code still running the previous release. Only a `.contract.sql`
 * migration, shipped a release after the code stopped depending on what it removes, may use them.
 */
const contractStatements: readonly (readonly [RegExp, string])[] = [
  [/\bDROP\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|TYPE|SCHEMA)\b/i, 'drops an object'],
  [/\bDROP\s+COLUMN\b/i, 'drops a column'],
  [/\bRENAME\b/i, 'renames something'],
  [/\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i, 'changes a column type'],
  [/\bSET\s+NOT\s+NULL\b/i, 'makes a column NOT NULL'],
  [/\bTRUNCATE\b/i, 'truncates a table'],
];

/** Removes comments, so the checks above judge statements only. */
function withoutComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/**
 * Splits SQL into its statements, without comments, the way Postgres reads quoting: a semicolon
 * inside a string, a quoted name, a comment or a dollar-quoted body does not end a statement.
 */
export function splitStatements(sql: string): readonly string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;
  const copyUntil = (end: string, escapes: boolean): void => {
    // `index` is at the opening quote, which is copied too.
    current += sql[index] ?? '';
    index += 1;
    while (index < sql.length) {
      const character = sql[index] ?? '';
      if (escapes && character === '\\') {
        current += sql.slice(index, index + 2);
        index += 2;
        continue;
      }
      current += character;
      index += 1;
      if (character === end) {
        if (sql[index] === end) {
          current += end;
          index += 1;
          continue;
        }
        return;
      }
    }
  };
  while (index < sql.length) {
    const character = sql[index] ?? '';
    const rest = sql.slice(index);
    const dollar = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
    if (rest.startsWith('--')) {
      const newline = sql.indexOf('\n', index);
      index = newline === -1 ? sql.length : newline;
      current += ' ';
    } else if (rest.startsWith('/*')) {
      let depth = 0;
      while (index < sql.length) {
        if (sql.startsWith('/*', index)) {
          depth += 1;
          index += 2;
        } else if (sql.startsWith('*/', index)) {
          depth -= 1;
          index += 2;
          if (depth === 0) {
            break;
          }
        } else {
          index += 1;
        }
      }
      current += ' ';
    } else if (character === "'") {
      // E'...' strings treat a backslash as an escape.
      copyUntil("'", /[eE]$/.test(current) && !/[A-Za-z0-9_]/.test(current.at(-2) ?? ''));
    } else if (character === '"') {
      copyUntil('"', false);
    } else if (dollar !== null) {
      const tag = dollar[0];
      const close = sql.indexOf(tag, index + tag.length);
      const end = close === -1 ? sql.length : close + tag.length;
      current += sql.slice(index, end);
      index = end;
    } else if (character === ';') {
      statements.push(current.trim());
      current = '';
      index += 1;
    } else {
      current += character;
      index += 1;
    }
  }
  statements.push(current.trim());
  return statements.filter((statement) => statement !== '');
}

function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/**
 * Parses migration files into the order they apply in. Names are `NNNN_words.sql`, numbered
 * from 0001 with no gaps; a name ending `.contract.sql` marks a contract migration, and one ending
 * `.no-transaction.sql` a migration that runs outside a transaction. An expand
 * migration that contains a contract statement is rejected (expand-then-contract).
 */
export function parseMigrationFiles(
  files: readonly MigrationFile[],
): Result<readonly Migration[], InvalidMigrationFiles> {
  const problems: string[] = [];
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = fileNamePattern.exec(file.fileName);
    const [, digits, name, contract] = match ?? [];
    if (digits === undefined || name === undefined) {
      problems.push(`${file.fileName}: expected a name like 0001_create_tickets.sql`);
      continue;
    }
    const phase: MigrationPhase = contract === '.contract' ? 'contract' : 'expand';
    let outsideTransaction: Migration['outsideTransaction'];
    if (contract === '.no-transaction') {
      const statements = splitStatements(file.sql);
      const [only, ...others] = statements;
      if (only === undefined || others.length > 0) {
        problems.push(
          `${file.fileName}: a .no-transaction.sql migration holds exactly one statement, found ${String(statements.length)}`,
        );
      } else {
        const index = concurrentIndexPattern.exec(only)?.[1];
        if (index === undefined) {
          problems.push(
            `${file.fileName}: its one statement must be CREATE [UNIQUE] INDEX CONCURRENTLY <name> ON ..., without IF NOT EXISTS`,
          );
        } else {
          outsideTransaction = { indexName: index.toLowerCase() };
        }
      }
    } else if (/\bCONCURRENTLY\b/i.test(withoutComments(file.sql))) {
      problems.push(
        `${file.fileName}: CONCURRENTLY cannot run in a transaction; name the file NNNN_words.no-transaction.sql and put that one statement in it`,
      );
    }
    if (phase === 'expand') {
      const statements = withoutComments(file.sql);
      for (const [pattern, what] of contractStatements) {
        if (pattern.test(statements)) {
          problems.push(
            `${file.fileName}: ${what}, which only a .contract.sql migration may do (expand-then-contract)`,
          );
        }
      }
    }
    migrations.push({
      version: Number(digits),
      name,
      phase,
      outsideTransaction,
      sql: file.sql,
      checksum: checksumOf(file.sql),
    });
  }

  const sorted = migrations.toSorted((a, b) => a.version - b.version);
  sorted.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      problems.push(
        `expected migration ${String(index + 1).padStart(4, '0')}, found ${String(migration.version).padStart(4, '0')}: numbers start at 0001 with no gaps or repeats`,
      );
    }
  });

  if (problems.length > 0) {
    return err({
      code: 'InvalidMigrationFiles',
      message: `Invalid migration files: ${problems.join('; ')}.`,
      problems,
    });
  }
  return ok(sorted);
}

/**
 * Chooses the migrations still to apply, after checking that every recorded migration still
 * exists with the same contents. A migration that has been applied is never edited; a change
 * goes in a new migration.
 */
export function pendingMigrations(
  migrations: readonly Migration[],
  applied: readonly AppliedMigration[],
): Result<readonly Migration[], MigrationDrift> {
  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  const problems: string[] = [];
  for (const record of applied) {
    const migration = byVersion.get(record.version);
    const label = String(record.version).padStart(4, '0');
    if (migration === undefined) {
      problems.push(`migration ${label} was applied but its file is missing`);
    } else if (migration.checksum !== record.checksum) {
      problems.push(`migration ${label} changed after it was applied`);
    }
  }
  if (problems.length > 0) {
    return err({
      code: 'MigrationDrift',
      message: `The database does not match the migration files: ${problems.join('; ')}.`,
      problems,
    });
  }
  const appliedVersions = new Set(applied.map((record) => record.version));
  return ok(migrations.filter((migration) => !appliedVersions.has(migration.version)));
}
