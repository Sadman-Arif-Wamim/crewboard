import type { RunId, RunnerId, UserId } from './ids.ts';

/**
 * Who is making a request: a signed-in person, an agent acting for one run, or a paired runner.
 * Sign-in, the run's capability token (ADR 0011) or the runner's credential (ADR 0026)
 * establishes it; everything else only receives it.
 */
export type Principal =
  | { readonly kind: 'user'; readonly userId: UserId }
  | { readonly kind: 'agent'; readonly runId: RunId }
  | { readonly kind: 'runner'; readonly runnerId: RunnerId };
