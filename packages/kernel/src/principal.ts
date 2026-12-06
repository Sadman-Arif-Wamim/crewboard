import type { RunId, UserId } from './ids.ts';

/**
 * Who is making a request: a signed-in person, or an agent acting for one run. Sign-in (and the
 * run's capability token, ADR 0011) establishes it; everything else only receives it.
 */
export type Principal =
  | { readonly kind: 'user'; readonly userId: UserId }
  | { readonly kind: 'agent'; readonly runId: RunId };
