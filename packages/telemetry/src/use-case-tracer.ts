import type { Tracer } from '@crewboard/app';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';

/** The instrumentation scope of every use-case span. */
const useCaseScope = '@crewboard/app';

/** The fallback value the semantic conventions define for `error.type`. */
const otherErrorType = '_OTHER';

/** The exception's class name, such as `TypeError`. Never its message, which may hold personal data. */
function errorTypeOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : otherErrorType;
}

/**
 * The `Tracer` port of `@crewboard/app`, over the OpenTelemetry API. Spans go to whatever
 * `startTelemetry` registered for the process, and nowhere when nothing was registered. `scope`
 * names what the spans are about when that is not the app's use cases, such as a runner's jobs.
 */
export function createUseCaseTracer(scope = useCaseScope): Tracer {
  const tracer = trace.getTracer(scope);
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
