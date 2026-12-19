// One trace from a request to the workflow and activities it starts (ADR 0039), on Temporal's
// time-skipping test server, with the real interceptors and telemetry recording in memory.
import { Writable } from 'node:stream';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createSeededIdGenerator,
  createSeededRandom,
  createManualClock,
} from '@crewboard/kernel/testing';
import { inRemoteTrace, startTelemetry } from '@crewboard/telemetry';
import { createRecordingExporter } from '@crewboard/telemetry/testing';
import { Client } from '@temporalio/client';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../logger.ts';
import {
  createTimeSkippingEnvironment,
  silentLogger,
  testClientIdentity,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import {
  tracingClientInterceptors,
  workerTracing,
  workflowInterceptorModules,
} from '../tracing.ts';
import type { provisionRepository } from './provision-repository.ts';

const requestTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const requestSpanId = '00f067aa0ba902b7';

describe('tracing a workflow', () => {
  it('records the workflow and its activities under the request’s trace, logs included', async () => {
    const recording = createRecordingExporter();
    const telemetry = startTelemetry({
      serviceName: 'crewboard-worker',
      serviceVersion: '0.0.0',
      config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
      spanExporter: recording.exporter,
    });
    const logged: string[] = [];
    const logger = createLogger({
      level: 'info',
      base: { pid: 0, hostname: 'test-host.example' },
      stream: new Writable({
        write(chunk: Buffer, _encoding, callback) {
          logged.push(chunk.toString('utf8'));
          callback();
        },
      }),
    });
    const env = await createTimeSkippingEnvironment();
    try {
      const ids = createSeededIdGenerator(
        createManualClock({ startEpochMs: 1_800_000_000_000 }),
        createSeededRandom(39),
      );
      const projectId = ProjectId.generate(ids);
      const taskQueue = uniqueTaskQueue();
      const worker = await Worker.create({
        connection: env.nativeConnection,
        identity: testWorkerIdentity,
        taskQueue,
        workflowBundle: await bundleWorkflowCode({
          workflowsPath,
          workflowInterceptorModules: [...workflowInterceptorModules],
          logger: silentLogger,
        }),
        ...workerTracing(telemetry, true),
        activities: {
          createProjectRepository: () => {
            logger.info('inside an activity');
            return Promise.resolve('3b18e512dba79e4c8300dd08aeb37f8e728b8dad');
          },
          recordProjectRepository: () => Promise.resolve(),
        },
      });
      const client = new Client({
        connection: env.connection,
        identity: testClientIdentity,
        interceptors: tracingClientInterceptors(),
      });

      await worker.runUntil(
        inRemoteTrace({ traceparent: `00-${requestTraceId}-${requestSpanId}-01` }, () =>
          client.workflow.execute<typeof provisionRepository>('provisionRepository', {
            taskQueue,
            workflowId: projectId,
            args: [
              {
                orgId: OrgId.generate(ids),
                projectId,
                seed: null,
                createdAtEpochMs: 1_800_000_000_000,
                traceId: requestTraceId,
              },
            ],
          }),
        ),
      );
    } finally {
      await env.teardown();
      await telemetry.shutdown();
    }

    const spans = recording.spans();
    const named = (name: string) => {
      const span = spans.find((candidate) => candidate.name === name);
      if (span === undefined) {
        throw new Error(`No span ${name} in ${spans.map((each) => each.name).join(', ')}.`);
      }
      return span;
    };
    const start = named('StartWorkflow:provisionRepository');
    const run = named('RunWorkflow:provisionRepository');
    const activity = named('RunActivity:createProjectRepository');
    for (const span of [start, run, activity]) {
      expect(span.spanContext().traceId).toBe(requestTraceId);
    }
    expect(start.parentSpanContext?.spanId).toBe(requestSpanId);
    expect(run.parentSpanContext?.spanId).toBe(start.spanContext().spanId);

    const line = logged.find((each) => each.includes('inside an activity'));
    expect(JSON.parse(line ?? '{}')).toMatchObject({
      trace_id: requestTraceId,
      span_id: activity.spanContext().spanId,
    });
  }, 180_000);
});
