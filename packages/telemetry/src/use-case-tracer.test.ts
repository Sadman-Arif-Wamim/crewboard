import { inUseCaseSpan } from '@crewboard/app';
import { err, ok } from '@crewboard/kernel';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { beforeAll, describe, expect, it } from 'vitest';
import { startTelemetry } from './telemetry.ts';
import { createRecordingExporter } from './testing.ts';
import { createUseCaseTracer } from './use-case-tracer.ts';

let spans: readonly ReadableSpan[] = [];
const outcomes: Record<string, unknown> = {};

function spanNamed(name: string): ReadableSpan {
  const found = spans.find((span) => span.name === name);
  if (found === undefined) {
    throw new Error(`No span named ${name} was exported.`);
  }
  return found;
}

/** Settles `work`, keeping what it resolved or rejected with under `key`. */
async function keep(key: string, work: () => Promise<unknown>): Promise<void> {
  outcomes[key] = await work().catch((error: unknown) => error);
}

// The SDK registers itself process-wide and exports spans in batches, so this file starts it
// once, runs every use case, and shuts it down to flush what they recorded.
beforeAll(async () => {
  const recording = createRecordingExporter();
  const telemetry = startTelemetry({
    serviceName: 'crewboard-example',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: recording.exporter,
  });
  const tracer = createUseCaseTracer();

  await keep('succeeded', () =>
    inUseCaseSpan(tracer, 'succeed', () => {
      trace.getTracer('example').startSpan('example query').end();
      return Promise.resolve(ok('done'));
    }),
  );
  await keep('refused', () =>
    inUseCaseSpan(tracer, 'refuse', () =>
      Promise.resolve(err({ code: 'TicketNotReady', message: 'Its blockers are not done.' })),
    ),
  );
  await keep('threw', () =>
    inUseCaseSpan(tracer, 'throw', () =>
      Promise.reject(new TypeError('example-person@example.com is not a ticket')),
    ),
  );
  await keep('threwNonError', () =>
    inUseCaseSpan(tracer, 'throwNonError', () =>
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error on purpose.
      Promise.reject('example-reason'),
    ),
  );

  await telemetry.shutdown();
  spans = recording.spans();
});

describe('createUseCaseTracer', () => {
  it('records a use case as an active span, under which its queries nest', () => {
    const useCase = spanNamed('app.succeed');

    expect(outcomes['succeeded']).toEqual(ok('done'));
    expect(useCase.instrumentationScope.name).toBe('@crewboard/app');
    expect(useCase.status.code).toBe(SpanStatusCode.UNSET);
    expect(useCase.attributes).toEqual({});
    expect(spanNamed('example query').parentSpanContext?.spanId).toBe(useCase.spanContext().spanId);
  });

  it('records an expected failure as its code, leaving the status unset', () => {
    const refused = spanNamed('app.refuse');

    expect(refused.attributes).toEqual({ 'crewboard.error.code': 'TicketNotReady' });
    expect(refused.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('marks an exception as an error with its class name, never its message', () => {
    const threw = spanNamed('app.throw');

    expect(outcomes['threw']).toBeInstanceOf(TypeError);
    expect(threw.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(threw.attributes).toEqual({ 'error.type': 'TypeError' });
    expect(threw.events).toEqual([]);
  });

  it('names a thrown value that is not an Error as other', () => {
    expect(spanNamed('app.throwNonError').attributes).toEqual({ 'error.type': '_OTHER' });
  });
});
