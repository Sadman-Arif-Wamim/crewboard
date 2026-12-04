/** The success variant of a `Result`. */
export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

/** The failure variant of a `Result`. */
export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

/** The outcome of an operation that can fail in an expected way. */
export type Result<T, E> = Ok<T> | Err<E>;

type OkValue<R> = R extends Ok<infer T> ? T : never;
type ErrValue<R> = R extends Err<infer E> ? E : never;

/** Wraps a value as a success. */
export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

/** Wraps an error as a failure. */
export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

/** Transforms the value of a success; a failure passes through unchanged. */
export function map<T, U, E>(result: Result<T, E>, transform: (value: T) => U): Result<U, E> {
  return result.ok ? ok(transform(result.value)) : result;
}

/** Transforms the error of a failure; a success passes through unchanged. */
export function mapError<T, E, F>(result: Result<T, E>, transform: (error: E) => F): Result<T, F> {
  return result.ok ? result : err(transform(result.error));
}

/** Chains an operation that can itself fail, running it only on a success. */
export function andThen<T, U, E, F>(
  result: Result<T, E>,
  next: (value: T) => Result<U, F>,
): Result<U, E | F> {
  return result.ok ? next(result.value) : result;
}

/**
 * Turns a list or tuple of results into one result: all the values, in order, or the first
 * error. Element types are kept, so `combine([a, b])` types its value as `[A, B]`.
 */
export function combine<const R extends readonly Result<unknown, unknown>[]>(
  results: R,
): Result<{ readonly [K in keyof R]: OkValue<R[K]> }, ErrValue<R[number]>> {
  const values: unknown[] = [];
  for (const result of results) {
    if (!result.ok) {
      // Safe: `result` is an element of `R` and a failure, so its error is an `ErrValue<R[number]>`.
      return result as Err<ErrValue<R[number]>>;
    }
    values.push(result.value);
  }
  // Safe: `values` holds each element's value in order, which is exactly the mapped tuple type.
  return ok(values as { readonly [K in keyof R]: OkValue<R[K]> });
}

/** Folds a result into one value by handling both variants. */
export function match<T, E, A, B>(
  result: Result<T, E>,
  handlers: { readonly ok: (value: T) => A; readonly err: (error: E) => B },
): A | B {
  return result.ok ? handlers.ok(result.value) : handlers.err(result.error);
}

/**
 * Ends an exhaustive `switch`: the compiler rejects the call if any case is unhandled. Reaching it
 * at runtime means a value broke its type, which is a bug, so it throws.
 */
export function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`);
}
