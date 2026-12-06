import { Writable } from 'node:stream';
import { startTelemetry, type Telemetry } from '@crewboard/telemetry';
import { createRecordingExporter, inTracedRequest } from '@crewboard/telemetry/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, toTemporalLogger } from './logger.ts';

let telemetry: Telemetry;

// The SDK registers itself process-wide, so this file starts it once.
beforeAll(() => {
  telemetry = startTelemetry({
    serviceName: 'crewboard-worker',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: createRecordingExporter().exporter,
  });
});

afterAll(async () => {
  await telemetry.shutdown();
});

function capture(): { readonly stream: Writable; readonly lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line !== '')
        // Safe: pino writes exactly one JSON object per line.
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

const base = { pid: 0, hostname: 'test-host.example' } as const;

describe('worker logger with telemetry', () => {
  it('writes the trace and span IDs on lines logged inside a span, Temporal lines included', async () => {
    const output = capture();
    const logger = createLogger({ level: 'info', stream: output.stream, base });
    const span = await inTracedRequest(() => {
      logger.info('inside a span');
      toTemporalLogger(logger).info('from the Temporal SDK', { taskQueue: 'example-queue' });
    });
    expect(output.lines()).toMatchObject([
      { msg: 'inside a span', trace_id: span.traceId, span_id: span.spanId },
      { msg: 'from the Temporal SDK', trace_id: span.traceId, span_id: span.spanId },
    ]);
  });

  it('writes no trace fields outside a span', () => {
    const output = capture();
    createLogger({ level: 'info', stream: output.stream, base }).info('outside any span');
    expect(Object.keys(output.lines()[0] ?? {}).sort()).toEqual([
      'hostname',
      'level',
      'msg',
      'pid',
      'time',
    ]);
  });
});
