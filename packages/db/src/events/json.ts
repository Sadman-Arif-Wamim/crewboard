import { err, ok, type Result } from '@crewboard/kernel';

/** A value that JSON can represent exactly. */
export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** A JSON value Postgres `jsonb` cannot store, or RFC 8785 cannot canonicalize. */
export interface UnstorableJson {
  /** Where the problem is, such as `$.items[2].name`. */
  readonly path: string;
  readonly reason: string;
}

/** Deep enough for any real payload; deeper input is far more likely a cycle than data. */
const maxDepth = 64;

const nul = '\u0000';

/** A UTF-16 surrogate without its partner: not Unicode text, so I-JSON (RFC 7493) forbids it. */
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function checkString(text: string): string | undefined {
  if (text.includes(nul)) {
    return 'contains U+0000, which Postgres jsonb cannot store';
  }
  if (loneSurrogate.test(text)) {
    return 'contains a lone UTF-16 surrogate, which is not valid Unicode';
  }
  return undefined;
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function propertyPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function findProblem(value: unknown, path: string, depth: number): UnstorableJson | undefined {
  if (depth > maxDepth) {
    return { path, reason: `is nested more than ${String(maxDepth)} levels deep` };
  }
  if (value === null || typeof value === 'boolean') {
    return undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : { path, reason: 'is not a finite number' };
  }
  if (typeof value === 'string') {
    const reason = checkString(value);
    return reason === undefined ? undefined : { path, reason };
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const problem = findProblem(item, `${path}[${String(index)}]`, depth + 1);
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }
  if (typeof value === 'object' && isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const keyReason = checkString(key);
      if (keyReason !== undefined) {
        return { path, reason: `has a key that ${keyReason}` };
      }
      const problem = findProblem(item, propertyPath(path, key), depth + 1);
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }
  return { path, reason: `is a ${typeof value}, not a JSON value` };
}

/**
 * Checks that a value is plain JSON that survives a round trip through Postgres `jsonb`
 * unchanged once canonicalized: finite numbers, strings without U+0000 or lone surrogates, plain
 * objects and arrays, nested at most 64 levels.
 */
export function checkStorableJson(value: unknown, path = '$'): Result<JsonValue, UnstorableJson> {
  const problem = findProblem(value, path, 0);
  // Safe: findProblem walked the whole value and found only JSON types.
  return problem === undefined ? ok(value as JsonValue) : err(problem);
}

function serialize(value: JsonValue): string {
  if (typeof value === 'number') {
    // ECMAScript's Number-to-string, which JSON.stringify uses, is the form RFC 8785 requires,
    // including -0 written as 0.
    return JSON.stringify(value);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(serialize).join(',')}]`;
  }
  // Safe: every other JsonValue is an object of JSON values.
  const record = value as { readonly [key: string]: JsonValue };
  // The default sort compares UTF-16 code units, which is the key order RFC 8785 requires.
  const keys = Object.keys(record).sort();
  const members = keys.map((key) => {
    const item = record[key];
    if (item === undefined) {
      throw new Error('A key listed by Object.keys has no value.');
    }
    return `${JSON.stringify(key)}:${serialize(item)}`;
  });
  return `{${members.join(',')}}`;
}

/**
 * Serializes a value with the JSON Canonicalization Scheme (RFC 8785), so equal values always
 * give the same bytes. The output is part of the event hash contract (ADR 0009): never change it.
 * Throws if the value is not storable JSON, which `checkStorableJson` rules out beforehand.
 */
export function canonicalJson(value: JsonValue): string {
  const checked = checkStorableJson(value);
  if (!checked.ok) {
    throw new TypeError(`Cannot canonicalize: ${checked.error.path} ${checked.error.reason}.`);
  }
  return serialize(value);
}
