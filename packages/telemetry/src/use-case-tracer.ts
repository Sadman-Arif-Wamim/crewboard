import type { Tracer } from '@crewboard/app';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';

/** The instrumentation scope of every use-case span. */
const scopeName = '@crewboard/app';

/** The fallback value the semantic conventions define for `error.type`. */
const otherErrorType = '_OTHER';

/** The exception's class name, such as `TypeError`. Never its message, which may hold personal data. */
function errorTypeOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : otherErrorType;
}

/**
 * The `Tracer` port of `@crewboard/app`, over the OpenTelemetry API. Spans go to whatever
 * `startTelemetry` registered for the process, and nowhere when nothing was registered.
 */
export function createUseCaseTracer(): Tracer {
  const tracer = trace.getTracer(scopeName);
  return {
    inActiveSpan: (name, work) =>
      tracer.startActiveSpan(name, async (span) => {
        try {
          return await work({
            setAttribute: (key, value) => {
              span.setAttribute(key, value);
            },
            recordException: (error) => {
              span.setAttribute(ATTR_ERROR_TYPE, errorTypeOf(error));
              span.setStatus({ code: SpanStatusCode.ERROR });
            },
          });
        } finally {
          span.end();
        }
      }),
  };
}
