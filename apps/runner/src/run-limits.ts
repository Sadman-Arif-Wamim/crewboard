// What an agent may use in its turn, whatever its engine (ADR 0049), and what it did use. The runner
// counts everything itself: only the tokens are the engine's word, and nothing is decided by them.
import { tokenTotalsOf, type RunLimits, type RunUsage, type TokenTotals } from '@crewboard/domain';

/** The limits of one turn, in the units they are counted in. */
export interface TurnLimits {
  readonly timeMs: number;
  /** Distinct tool calls the agent reports, or its requests to the runner if those are more. */
  readonly steps: number;
  /** Every byte the agent sends over ACP. */
  readonly outputBytes: number;
}

export type LimitReason = 'time_limit_reached' | 'step_limit_reached' | 'output_limit_reached';

const bytesPerMib = 1024 * 1024;
const msPerMinute = 60_000;

/** The job's limits, with the agent's turn at `timeMinutes`. */
export function turnLimitsOf(limits: RunLimits, timeMinutes: number): TurnLimits {
  return {
    timeMs: timeMinutes * msPerMinute,
    steps: limits.steps,
    outputBytes: limits.outputMib * bytesPerMib,
  };
}

/** Which limit was reached, for people. */
export function limitWords(reason: LimitReason, limits: TurnLimits): string {
  switch (reason) {
    case 'time_limit_reached':
      return limits.timeMs < msPerMinute
        ? `Limit reached: time (${String(limits.timeMs)} ms).`
        : `Limit reached: time (${String(Math.round(limits.timeMs / msPerMinute))} minutes).`;
    case 'step_limit_reached':
      return `Limit reached: steps (${String(limits.steps)}).`;
    case 'output_limit_reached':
      return `Limit reached: output (${String(limits.outputBytes / bytesPerMib)} MiB).`;
  }
}

/** Counts what a turn uses, and says once when it goes past the steps or the output it may use. */
export interface TurnMeter {
  /** The turn begins: from now on what the agent does counts. */
  begin(): void;
  output(bytes: number): void;
  steps(total: number): void;
  tokens(reported: TokenTotals | null): void;
  /** The turn is over, or was cut short: nothing after this counts, but tokens still may. */
  end(): void;
  /** Undefined when no turn began. */
  usage(): RunUsage | undefined;
}

export function createTurnMeter(
  limits: TurnLimits,
  onLimit: (reason: LimitReason) => void,
  now: () => number = () => performance.now(),
): TurnMeter {
  let begunAt: number | undefined;
  let endedAt: number | undefined;
  let outputBytes = 0;
  let steps = 0;
  let tokens: TokenTotals | null = null;
  const isCounting = () => begunAt !== undefined && endedAt === undefined;
  return {
    begin: () => {
      begunAt ??= now();
    },
    output: (bytes) => {
      if (isCounting()) {
        outputBytes += bytes;
        if (outputBytes > limits.outputBytes) {
          onLimit('output_limit_reached');
        }
      }
    },
    steps: (total) => {
      if (isCounting()) {
        steps = total;
        if (steps > limits.steps) {
          onLimit('step_limit_reached');
        }
      }
    },
    tokens: (reported) => {
      tokens = reported;
    },
    end: () => {
      if (begunAt !== undefined) {
        endedAt ??= now();
      }
    },
    usage: () =>
      begunAt === undefined
        ? undefined
        : { turnMs: Math.round((endedAt ?? now()) - begunAt), steps, outputBytes, tokens },
  };
}

function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? { ...value } : {};
}

/**
 * The tokens an engine says its turn took, from the `_meta` of its answer to the prompt. ACP has no
 * stable field for them yet, but agents put them at `quota.token_count`: Claude's adapter and
 * crewboard's own agent in camel case, Gemini's in snake case. Untrusted: a number that cannot be
 * right is left out. Null when nothing is left.
 */
export function reportedTokens(meta: unknown): TokenTotals | null {
  const count = fieldsOf(fieldsOf(fieldsOf(meta)['quota'])['token_count']);
  return tokenTotalsOf({
    total: count['totalTokens'],
    input: count['inputTokens'] ?? count['input_tokens'],
    cachedInput: count['cachedInputTokens'],
    cachedWrite: count['cachedWriteTokens'],
    output: count['outputTokens'] ?? count['output_tokens'],
  });
}

/** More git commands, downloads and uploads than any run makes, each with its own timeout. */
const mostRepositoryOperations = 30;
/** How many times an agent's start is waited for: `initialize`, then `session/new`. */
const startSteps = 2;
/** The stage's tests, and once more when they fail on work they had passed on (ADR 0050). */
const mostTestRuns = 2;
/** The project's setup: before the agent, and before each run of the tests (ADR 0054). */
const mostSetupRuns = 3;
/** For the calls of the API and for stopping programs. */
const restMs = 10 * msPerMinute;

/**
 * The most time these settings allow a run beside its agent's turn, which the server is told with
 * each claim: it must never take back a job that is still within them (ADR 0050).
 */
export function besideTurnMs(settings: {
  readonly startTimeoutMs: number;
  readonly testTimeoutMs: number;
  readonly setupTimeoutMs: number;
  readonly repositoryTimeoutMs: number;
}): number {
  return (
    startSteps * settings.startTimeoutMs +
    mostTestRuns * settings.testTimeoutMs +
    mostSetupRuns * settings.setupTimeoutMs +
    mostRepositoryOperations * settings.repositoryTimeoutMs +
    restMs
  );
}
