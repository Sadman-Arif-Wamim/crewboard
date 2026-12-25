import { defaultRoleLimits, defaultRunnerEngines } from '@crewboard/domain';
import { createRequire } from 'node:module';
import { createSeededRandom, createManualClock } from '@crewboard/kernel/testing';
import {
  createUseCaseTracer,
  currentTraceCarrier,
  startTelemetry,
  type Telemetry,
} from '@crewboard/telemetry';
import { createRecordingExporter, type RecordingExporter } from '@crewboard/telemetry/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ClaimAnswer, ClaimedJob, StageJobApi } from './api.ts';
import { startClaimLoop } from './claim-loop.ts';
import { inJobTrace, tracedFetch } from './job-trace.ts';
import { failedRun } from './run-work.ts';
import { claimedContract } from './test-support/contract.ts';

const stageTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let telemetry: Telemetry;
let recording: RecordingExporter;

// The SDK registers itself process-wide, so this file starts it once.
beforeAll(() => {
  recording = createRecordingExporter();
  telemetry = startTelemetry({
    serviceName: 'crewboard-runner',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: recording.exporter,
  });
  createRequire(import.meta.url)('node:http');
});

afterAll(async () => {
  await telemetry.shutdown();
});

const job: ClaimedJob = {
  id: 'example-job',
  projectId: 'example-project',
  ticketId: 'example-ticket',
  briefId: null,
  runId: 'example-run',
  stage: 'build',
  attempt: 1,
  engine: 'sim',
  contract: claimedContract('builder'),
  baseCommit: 'c0ffee'.padEnd(40, '0'),
  baseRunId: null,
  fencingToken: 1,
  leaseDurationMs: 30_000,
  limits: defaultRoleLimits.builder,
  baseTestsPassed: false,
  traceparent: `00-${stageTraceId}-00f067aa0ba902b7-01`,
};

it('runs and completes a claimed job in the trace it was queued in', async () => {
  const sent: (string | null)[] = [];
  const send = tracedFetch((request) => {
    sent.push(request.headers.get('traceparent'));
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const call = () => send(new Request('http://crewboard.example/'));
  let agentTrace: string | undefined;
  let claims = 0;
  let finish: () => void = () => undefined;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const api: StageJobApi = {
    claim: async (): Promise<ClaimAnswer> => {
      await call();
      claims += 1;
      return claims === 1 ? { kind: 'claimed', job } : { kind: 'none' };
    },
    renew: () => Promise.resolve({ kind: 'done' }),
    release: () => Promise.resolve({ kind: 'done' }),
    complete: async () => {
      await call();
      finish();
      return { kind: 'done' };
    },
  };
  const loop = startClaimLoop(
    {
      api,
      handler: {
        run: async () => {
          await call();
          // What the agent's session is given for its MCP calls.
          agentTrace = currentTraceCarrier().traceparent;
          return { kind: 'finished', result: failedRun('agent_failed', 'An example.') };
        },
      },
      engines: () => defaultRunnerEngines,
      clock: createManualClock({ startEpochMs: 1_800_000_000_000 }),
      random: createSeededRandom(39),
      sleep: (_durationMs, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('stopped'));
          });
        }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      inJob: inJobTrace(createUseCaseTracer('@crewboard/runner')),
    },
    { idlePollMs: 1_000, maxBackoffMs: 1_000 },
  );
  await completed;
  await loop.stop();
  await telemetry.shutdown();

  const [claim, during, completion] = sent;
  expect(claim).toBeNull();
  expect(during).toContain(stageTraceId);
  expect(completion).toContain(stageTraceId);
  expect(agentTrace).toContain(stageTraceId);
  const span = recording.spans().find((candidate) => candidate.name === 'runner.run_job');
  expect(span?.spanContext().traceId).toBe(stageTraceId);
  expect(span?.attributes).toEqual({
    'crewboard.run.id': 'example-run',
    'crewboard.ticket.id': 'example-ticket',
  });
});
