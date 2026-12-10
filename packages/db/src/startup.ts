import type { Clock, Random, Result } from '@crewboard/kernel';
import type { UnsafeDatabaseRole } from './role-check.ts';

/** What the startup check concluded about the database role. */
export type StartupRoleCheck =
  /** Row-level security applies to the role: safe to serve. */
  | { readonly kind: 'safe'; readonly role: string }
  /** The role is a superuser or has BYPASSRLS. Retrying cannot change that. */
  | { readonly kind: 'unsafe'; readonly error: UnsafeDatabaseRole }
  /** The database never answered before the startup timeout. */
  | { readonly kind: 'unreachable'; readonly attempts: number; readonly lastError: unknown };

export interface StartupLog {
  warn(details: Record<string, unknown>, message: string): void;
}

export interface StartupCheckDeps {
  /** Resolves with the role's verdict; rejects if the database cannot be reached. */
  readonly checkRole: (signal: AbortSignal) => Promise<Result<string, UnsafeDatabaseRole>>;
  readonly clock: Clock;
  /** Spreads retries out, so several servers starting together do not retry in step. */
  readonly random: Random;
  readonly sleep: (durationMs: number) => Promise<void>;
  readonly log: StartupLog;
}

export interface StartupCheckOptions {
  /** How long to keep retrying an unreachable database. */
  readonly timeoutMs: number;
  /** The longest one attempt may take. Defaults to 5 seconds. */
  readonly attemptTimeoutMs?: number;
  /** The wait after the first failure, before jitter; it doubles after each one. Defaults to 250 ms. */
  readonly initialDelayMs?: number;
  /** The longest wait between attempts, before jitter. Defaults to 5 seconds. */
  readonly maxDelayMs?: number;
}

/** Exponential backoff with equal jitter: between half and all of the capped delay. */
export function retryDelayMs(
  attempt: number,
  random: Random,
  options: { readonly initialDelayMs: number; readonly maxDelayMs: number },
): number {
  const capped = Math.min(options.maxDelayMs, options.initialDelayMs * 2 ** (attempt - 1));
  return Math.round(capped / 2 + (random.nextUint32() / 2 ** 32) * (capped / 2));
}

/**
 * Checks the database role at startup. An unreachable database is retried with backoff until
 * `timeoutMs` has passed, logging each failed attempt. An unsafe role ends the check at once.
 */
export async function waitForSafeDatabaseRole(
  deps: StartupCheckDeps,
  options: StartupCheckOptions,
): Promise<StartupRoleCheck> {
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 5_000;
  const delays = {
    initialDelayMs: options.initialDelayMs ?? 250,
    maxDelayMs: options.maxDelayMs ?? 5_000,
  };
  const deadline = deps.clock.nowEpochMs() + options.timeoutMs;

  for (let attempt = 1; ; attempt += 1) {
    const remainingMs = deadline - deps.clock.nowEpochMs();
    try {
      const verdict = await deps.checkRole(
        AbortSignal.timeout(Math.max(1, Math.min(attemptTimeoutMs, remainingMs))),
      );
      return verdict.ok
        ? { kind: 'safe', role: verdict.value }
        : { kind: 'unsafe', error: verdict.error };
    } catch (error) {
      const delayMs = retryDelayMs(attempt, deps.random, delays);
      // Waiting would end past the deadline, so stop now rather than sleep for nothing.
      if (delayMs >= deadline - deps.clock.nowEpochMs()) {
        deps.log.warn(
          { err: error, attempt },
          'the database is not reachable; giving up after the startup timeout',
        );
        return { kind: 'unreachable', attempts: attempt, lastError: error };
      }
      deps.log.warn(
        { err: error, attempt, retryInMs: delayMs },
        'the database is not reachable yet; retrying',
      );
      await deps.sleep(delayMs);
    }
  }
}
