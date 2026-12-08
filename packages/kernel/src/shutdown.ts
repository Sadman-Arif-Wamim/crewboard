import { assertNever } from './result.ts';

// Kernel compiles without DOM or Node types so it stays runtime-neutral; both runtimes provide
// these timers as globals, and this is all of them the shutdown uses.
declare function setTimeout(callback: () => void, delayMs: number): unknown;
declare function clearTimeout(handle: unknown): void;

/** One named step of a graceful shutdown, such as stopping a server or closing a pool. */
export interface ShutdownStep {
  /** Identifies the step in log lines and in the result. */
  readonly name: string;
  readonly run: () => Promise<unknown>;
}

/** Where a shutdown logs its steps. A pino or Fastify logger fits. */
export interface ShutdownLog {
  info(fields: Readonly<Record<string, unknown>>, message: string): void;
  error(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export interface ShutdownOptions {
  /** Time allowed for the whole sequence, not for each step. */
  readonly graceMs: number;
  readonly log: ShutdownLog;
}

export type ShutdownResult =
  | { readonly kind: 'stopped' }
  /** The grace time ran out during `step`; the steps after it never ran. */
  | { readonly kind: 'timed-out'; readonly step: string }
  /** `step` was the first to fail; every other step still ran. */
  | { readonly kind: 'failed'; readonly step: string; readonly error: unknown };

type StepOutcome =
  | { readonly kind: 'finished' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'grace-passed' };

/** Settles once the step does, and turns a rejection or a synchronous throw into a value. */
async function settle(step: ShutdownStep): Promise<StepOutcome> {
  try {
    await step.run();
    return { kind: 'finished' };
  } catch (error) {
    return { kind: 'failed', error };
  }
}

/**
 * Runs shutdown steps one after another, each starting once the one before it has settled, and
 * logs every step that runs exactly once: finished, failed or timed out.
 *
 * `graceMs` bounds the whole sequence, not each step, so a stuck step cannot keep the process
 * alive forever. When it runs out, the step in progress is reported as timed out and the steps
 * after it never run; if that step settles later, nothing more is logged. That result is
 * reported even when an earlier step failed, because steps were left undone.
 *
 * A failing step does not stop the sequence: the steps after it still run, so pools still close
 * and telemetry is still flushed, and the result reports the first failure.
 *
 * Never rejects: failures, including a step that throws synchronously, are values in the result.
 */
export async function runShutdown(
  steps: readonly ShutdownStep[],
  options: ShutdownOptions,
): Promise<ShutdownResult> {
  const { graceMs, log } = options;
  let timer: unknown;
  const gracePassed = new Promise<StepOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: 'grace-passed' });
    }, graceMs);
  });
  try {
    let firstFailure: ShutdownResult | undefined;
    for (const step of steps) {
      const outcome = await Promise.race([settle(step), gracePassed]);
      switch (outcome.kind) {
        case 'finished':
          log.info({ step: step.name }, 'shutdown step finished');
          break;
        case 'failed':
          log.error({ step: step.name, err: outcome.error }, 'shutdown step failed');
          firstFailure ??= { kind: 'failed', step: step.name, error: outcome.error };
          break;
        case 'grace-passed':
          log.error({ step: step.name, grace_ms: graceMs }, 'shutdown step timed out');
          return { kind: 'timed-out', step: step.name };
        default:
          assertNever(outcome);
      }
    }
    return firstFailure ?? { kind: 'stopped' };
  } finally {
    clearTimeout(timer);
  }
}
