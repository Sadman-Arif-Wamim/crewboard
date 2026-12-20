import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { WorkflowHandle } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, type Logger, type WorkerOptions } from '@temporalio/worker';

/**
 * Where Temporal's test server binary is downloaded. It sits in the workspace's tool cache so
 * CI can cache it between runs (.github/workflows/ci.yml).
 */
export const testServerDownloadDir = fileURLToPath(
  new URL('../../../../node_modules/.cache/temporal', import.meta.url),
);

let runtimeInstalled = false;

/**
 * Takes the spans of workflows bundled with the tracing interceptors, and drops them. Without a
 * sink of that name, Temporal logs that the workflow referenced an unregistered one.
 */
export const discardedWorkflowSpans: NonNullable<WorkerOptions['sinks']> = {
  exporter: { export: { fn: () => undefined } },
};

/** Keeps the SDK to warnings and errors in test output; the Runtime can be installed only once. */
export function quietRuntime(): void {
  if (!runtimeInstalled) {
    Runtime.install({ logger: new DefaultLogger('WARN') });
    runtimeInstalled = true;
  }
}

/**
 * Fixed, fake identities for test workers and clients. Temporal records identities in workflow
 * histories, and its default is the real process ID and host name.
 */
export const testWorkerIdentity = 'test-worker@example';
export const testClientIdentity = 'test-client@example';

/**
 * Starts Temporal's time-skipping test server. The binary is pinned to the SDK's version and
 * cached for as long as the SDK version stays the same, so it is never fetched twice.
 */
export async function createTimeSkippingEnvironment(): Promise<TestWorkflowEnvironment> {
  await mkdir(testServerDownloadDir, { recursive: true });
  quietRuntime();
  return TestWorkflowEnvironment.createTimeSkipping({
    client: { identity: testClientIdentity },
    server: {
      executable: { type: 'cached-download', downloadDir: testServerDownloadDir, ttl: '3650 days' },
    },
  });
}

/** The workflows' entry point, which the worker runs and its image bundles. */
export { workflowsPath } from '../workflow-source.ts';

/** A fresh task queue, so tests sharing one environment never pick up each other's tasks. */
export function uniqueTaskQueue(): string {
  return `test-${randomUUID()}`;
}

const ignore = (): void => undefined;

/** Keeps the workflow bundler's progress messages out of test output. */
export const silentLogger: Logger = {
  log: ignore,
  trace: ignore,
  debug: ignore,
  info: ignore,
  warn: ignore,
  error: ignore,
};

/** A workflow history, as the client fetches it. */
export type History = Awaited<ReturnType<WorkflowHandle['fetchHistory']>>;
interface ProtoTime {
  readonly seconds?: { toString(): string } | number | null;
  readonly nanos?: number | null;
}

function toMs(time: ProtoTime | null | undefined): number {
  if (time?.seconds === undefined || time.seconds === null) {
    throw new Error('A history event is missing a timestamp or duration.');
  }
  return Number(time.seconds.toString()) * 1000 + Math.floor((time.nanos ?? 0) / 1_000_000);
}

/** What a workflow saw of time, read from its history rather than from the test server's clock. */
export interface WorkflowTimeline {
  /** From the first event to the last, in workflow time. */
  readonly durationMs: number;
  /** The duration of each timer that fired, in the order they fired. */
  readonly firedTimersMs: readonly number[];
}

/**
 * Reads a workflow's timeline from its history. The time-skipping test server keeps advancing
 * its own clock once nothing is running, so its current time cannot measure a workflow.
 */
export async function workflowTimeline(handle: WorkflowHandle): Promise<WorkflowTimeline> {
  const events = (await handle.fetchHistory()).events ?? [];
  const timerDurations = new Map<string, number>();
  const firedTimersMs: number[] = [];
  for (const event of events) {
    const started = event.timerStartedEventAttributes;
    if (started) {
      timerDurations.set(String(event.eventId), toMs(started.startToFireTimeout));
    }
    const fired = event.timerFiredEventAttributes;
    if (fired) {
      firedTimersMs.push(timerDurations.get(String(fired.startedEventId)) ?? Number.NaN);
    }
  }
  const first = events[0];
  const last = events.at(-1);
  return {
    durationMs: toMs(last?.eventTime) - toMs(first?.eventTime),
    firedTimersMs,
  };
}
