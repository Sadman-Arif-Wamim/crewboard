// What a run used (ADR 0049): what the runner counted against the run's limits, and the tokens its
// engine says it spent. The runner's counts are facts; the engine's are claims, so they are checked,
// capped and shown as the engine's own, and nothing is decided from them.

/** Tokens as an engine reports them; null for each it does not report. */
export interface TokenTotals {
  readonly total: number | null;
  readonly input: number | null;
  readonly cachedInput: number | null;
  readonly cachedWrite: number | null;
  readonly output: number | null;
}

export interface RunUsage {
  /** The agent's turn, up to when it ended or was stopped. */
  readonly turnMs: number;
  readonly steps: number;
  readonly outputBytes: number;
  /** Null when the engine reported none. */
  readonly tokens: TokenTotals | null;
}

/** The largest number of tokens believed; anything above it is ignored. */
export const maxReportedTokens = 1_000_000_000;

function believed(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= maxReportedTokens
    ? value
    : null;
}

/** The totals with every number that cannot be believed left out; null when none is left. */
export function tokenTotalsOf(
  reported: Readonly<Partial<Record<keyof TokenTotals, unknown>>>,
): TokenTotals | null {
  const totals: TokenTotals = {
    total: believed(reported.total),
    input: believed(reported.input),
    cachedInput: believed(reported.cachedInput),
    cachedWrite: believed(reported.cachedWrite),
    output: believed(reported.output),
  };
  return Object.values(totals).every((value) => value === null) ? null : totals;
}
