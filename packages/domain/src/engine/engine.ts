import { err, ok, type Brand, type DomainError, type Result } from '@crewboard/kernel';

/**
 * The name of an agent engine a runner can start (ADR 0043). The server knows engines only by
 * name: the command, its arguments and its variables stay on the runner's machine.
 */
export type EngineName = Brand<string, 'EngineName'>;

export type InvalidEngineName = DomainError<'InvalidEngineName'>;

/** The most engines one runner may report. */
export const maxRunnerEngines = 32;

const engineName = /^[a-z][a-z0-9-]{0,31}$/;

export function parseEngineName(input: string): Result<EngineName, InvalidEngineName> {
  return engineName.test(input)
    ? // Safe: checked just above.
      ok(input as EngineName)
    : err({
        code: 'InvalidEngineName',
        message:
          'An engine’s name must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter.',
      });
}

/** The simulated agent every runner has built in. Safe: it is a valid name. */
export const simulatedEngine = 'sim' as EngineName;

/** What a runner that says nothing of its engines has: the simulated agent alone. */
export const defaultRunnerEngines: readonly EngineName[] = [simulatedEngine];

/**
 * Parses the engines a runner reports, sorted and without repeats, so two reports of the same
 * engines are equal. None at all is valid: no engine on the runner's machine works.
 */
export function parseRunnerEngines(
  names: readonly string[],
): Result<readonly EngineName[], InvalidEngineName> {
  const engines = new Set<EngineName>();
  for (const name of names) {
    const engine = parseEngineName(name);
    if (!engine.ok) {
      return engine;
    }
    engines.add(engine.value);
  }
  if (engines.size > maxRunnerEngines) {
    return err({
      code: 'InvalidEngineName',
      message: `A runner may report at most ${String(maxRunnerEngines)} engines.`,
    });
  }
  return ok([...engines].sort());
}

/** Whether two parsed reports name the same engines. */
export function sameEngines(a: readonly EngineName[], b: readonly EngineName[]): boolean {
  return a.length === b.length && a.every((engine, index) => engine === b[index]);
}
