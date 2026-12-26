// Turns rows from pg, typed `unknown`, into checked values. Every cast in this package's queries
// goes through here.

function fieldOf(row: unknown, column: string): unknown {
  if (typeof row !== 'object' || row === null || !(column in row)) {
    throw new Error(`Expected the query to return a ${column} column.`);
  }
  // Safe: `column in row` was checked above.
  return (row as Record<string, unknown>)[column];
}

export function stringField(row: unknown, column: string): string {
  const value = fieldOf(row, column);
  if (typeof value !== 'string') {
    throw new Error(`Expected ${column} to be a string.`);
  }
  return value;
}

export function booleanField(row: unknown, column: string): boolean {
  const value = fieldOf(row, column);
  if (typeof value !== 'boolean') {
    throw new Error(`Expected ${column} to be a boolean.`);
  }
  return value;
}

/** An integer column; pg returns `integer` as a number and `bigint` as a string. */
export function integerField(row: unknown, column: string): number {
  const value = fieldOf(row, column);
  const parsed = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed)) {
    throw new Error(`Expected ${column} to be a safe integer.`);
  }
  return parsed;
}

/**
 * A `bytea` column as a plain `Uint8Array`. pg returns a Node `Buffer`, a subclass that compares
 * unequal to a `Uint8Array` with the same bytes; copying keeps `Buffer` inside this package.
 */
export function bytesField(row: unknown, column: string): Uint8Array {
  const value = fieldOf(row, column);
  if (!(value instanceof Uint8Array)) {
    throw new Error(`Expected ${column} to be bytes.`);
  }
  return new Uint8Array(value);
}

export function dateField(row: unknown, column: string): Date {
  const value = fieldOf(row, column);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`Expected ${column} to be a timestamp.`);
  }
  return value;
}

/** A `double precision` column, which pg returns as a number. */
export function numberField(row: unknown, column: string): number {
  const value = fieldOf(row, column);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected ${column} to be a finite number.`);
  }
  return value;
}

/** A `json` or `jsonb` column, which pg has already parsed. */
export function jsonField(row: unknown, column: string): unknown {
  return fieldOf(row, column);
}

/** A nullable boolean column. */
export function nullableBooleanField(row: unknown, column: string): boolean | null {
  return fieldOf(row, column) === null ? null : booleanField(row, column);
}

/** A nullable integer column. */
export function nullableIntegerField(row: unknown, column: string): number | null {
  return fieldOf(row, column) === null ? null : integerField(row, column);
}

/** A nullable timestamp column. */
export function nullableDateField(row: unknown, column: string): Date | null {
  return fieldOf(row, column) === null ? null : dateField(row, column);
}

/** A nullable `text` column. */
export function nullableStringField(row: unknown, column: string): string | null {
  return fieldOf(row, column) === null ? null : stringField(row, column);
}

/** A `text[]` column. */
export function stringArrayField(row: unknown, column: string): readonly string[] {
  const value = fieldOf(row, column);
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`Expected ${column} to be an array of strings.`);
  }
  return value;
}
