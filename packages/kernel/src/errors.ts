import type { Err } from './result.ts';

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

/** The `DomainError`s a function can return inside a `Result`; `never` for any other member. */
type FailuresOf<Member> = Member extends (...args: never[]) => infer Returned
  ? Returned extends Err<infer Failure>
    ? Failure extends DomainError<string>
      ? Failure
      : never
    : never
  : never;

/**
 * Every `DomainError` that a module's exported functions can return, including functions on
 * its exported objects, such as `TicketId.parse`. Pass `typeof` a namespace import. Adapters
 * derive their error mappings from this, so a new error in the module fails their typecheck
 * until it is mapped. Generic functions such as `err` contribute nothing.
 */
export type ModuleFailures<Module> = {
  readonly [Name in keyof Module]:
    | FailuresOf<Module[Name]>
    | (Module[Name] extends object
        ? {
            readonly [Inner in keyof Module[Name]]: FailuresOf<Module[Name][Inner]>;
          }[keyof Module[Name]]
        : never);
}[keyof Module];
