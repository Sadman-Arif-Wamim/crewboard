// What one run of the agent may use up. A small model that has lost its way does not stop by
// itself, so the agent stops, and says at which limit.

export interface RunLimits {
  /** How many questions the model is asked in all, tries included. */
  readonly questions: number;
  /** How often one question is asked before the run fails. */
  readonly tries: number;
  /** The most steps a plan may have: each writes one file. */
  readonly steps: number;
  /**
   * The most tickets a planner may propose. Fewer than the board takes: more would not fit in one
   * reply, and a small model that plans more has lost its way.
   */
  readonly tickets: number;
  /** The most text the run writes, in bytes. */
  readonly writtenBytes: number;
  /** How long the whole run may take: less than a stage's usual hour, so that this is what ends it. */
  readonly runMs: number;
  /**
   * How long the model's server may send nothing. Less than the runner's ten minutes, so the run
   * fails with the reason that says more.
   */
  readonly silenceMs: number;
}

export const defaultLimits: RunLimits = {
  questions: 40,
  tries: 3,
  steps: 8,
  tickets: 12,
  writtenBytes: 256 * 1024,
  runMs: 50 * 60_000,
  silenceMs: 8 * 60_000,
};

/** How long a planner's run may take: less than the 30 minutes that a runner gives it. */
export const plannerRunMs = 25 * 60_000;

/** The part of the model's context kept for its reply, in tokens. */
export const replyTokens = 4_096;
/**
 * How many bytes of text count as a token. The model's own count is not known here, so this is on
 * the safe side: code takes some three to four bytes a token.
 */
const bytesPerToken = 3;

/** How much text one question may hold, in bytes. */
export function questionBytes(contextTokens: number): number {
  return (contextTokens - replyTokens) * bytesPerToken;
}

/** Why a run ended before its work was done. The message goes to the runner, and so to the server. */
export interface RunFailure {
  readonly code:
    'ModelFailed' | 'InvalidReply' | 'LimitReached' | 'WorkspaceFailed' | 'BoardFailed';
  readonly message: string;
}
