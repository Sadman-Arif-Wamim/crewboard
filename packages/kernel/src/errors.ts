/**
 * An expected failure, returned as a value inside a `Result`, never thrown. `code` is stable:
 * clients, logs and HTTP problem responses rely on it, so it never changes once released.
 * Specific errors extend this with their own readonly fields.
 */
export interface DomainError<Code extends string> {
  readonly code: Code;
  readonly message: string;
}

/** Builds a `DomainError` whose `code` keeps its literal type. */
export function domainError<const Code extends string>(
  code: Code,
  message: string,
): DomainError<Code> {
  return { code, message };
}
