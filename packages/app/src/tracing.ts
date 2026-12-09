/** The span a use case runs in, as `inUseCaseSpan` sees it. */
export interface UseCaseSpan {
  setAttribute(key: string, value: string): void;
  /** Marks the span as failed by an exception: a bug or an infrastructure fault. */
  recordException(error: unknown): void;
}

/**
 * Starts spans for use cases. The telemetry package implements it over OpenTelemetry, so this
 * package never imports OpenTelemetry itself.
 */
export interface Tracer {
  /**
   * Runs `work` in a new span called `name`, which is the active span for everything `work`
   * awaits, such as database queries. Ends the span when `work` settles.
   */
  inActiveSpan<T>(name: string, work: (span: UseCaseSpan) => Promise<T>): Promise<T>;
}

/** The attribute that carries an expected failure's stable code, such as `SignInFailed`. */
export const errorCodeAttribute = 'crewboard.error.code';

/** The code of a failed `Result` whose error carries one; `undefined` for anything else. */
function failureCodeOf(outcome: unknown): string | undefined {
  if (
    typeof outcome === 'object' &&
    outcome !== null &&
    'ok' in outcome &&
    outcome.ok === false &&
    'error' in outcome &&
    typeof outcome.error === 'object' &&
    outcome.error !== null &&
    'code' in outcome.error &&
    typeof outcome.error.code === 'string'
  ) {
    return outcome.error.code;
  }
  return undefined;
}

/**
 * Runs a use case in a span named `app.<command>`, the one span the standards ask for per use
 * case. An expected failure (a failed `Result`) records its code and leaves the span's status
 * alone, because it is a business outcome. An exception marks the span as failed and is rethrown.
 */
export function inUseCaseSpan<T>(
  tracer: Tracer,
  command: string,
  work: () => Promise<T>,
): Promise<T> {
  return tracer.inActiveSpan(`app.${command}`, async (span) => {
    let outcome: T;
    try {
      outcome = await work();
    } catch (error) {
      span.recordException(error);
      throw error;
    }
    const code = failureCodeOf(outcome);
    if (code !== undefined) {
      span.setAttribute(errorCodeAttribute, code);
    }
    return outcome;
  });
}
