import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMigratedPostgres, startupTimeoutMs, type TestPostgres } from '@crewboard/db/testing';
import { Client, Connection, WorkflowFailedError } from '@temporalio/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testClientIdentity, uniqueTaskQueue } from './test-support/temporal.ts';
import { provisionRepository } from './workflows/provision-repository.ts';

// Runs against the Compose stack's Temporal server, which CI starts; set
// CREWBOARD_TEMPORAL_ADDRESS to use another one.
const temporalAddress = process.env['CREWBOARD_TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233';
const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));

/**
 * A database of these tests' own, started with Testcontainers. A worker's outbox dispatcher
 * delivers every organization's events, so one started on the Compose stack's database would
 * take other tests' events.
 */
let db: TestPostgres;
/** A repositories folder of the tests' own, removed afterwards. */
let reposDir: string;

beforeAll(async () => {
  [db, reposDir] = await Promise.all([
    startMigratedPostgres(),
    mkdtemp(join(tmpdir(), 'crewboard-worker-repos-')),
  ]);
}, startupTimeoutMs);

afterAll(async () => {
  await db.stop();
  await rm(reposDir, { recursive: true, force: true });
}, 60_000);

/**
 * The worker process logs the real host name in pino's base fields. Captured output is scrubbed
 * of it, so neither assertion messages nor anything copied from them can carry it.
 */
const realHostname = hostname();
function scrub(text: string): string {
  return realHostname === '' ? text : text.replaceAll(realHostname, 'test-host.example');
}

interface Exit {
  readonly code: number | null;
  readonly output: string;
}

/**
 * Starts the worker as its own process. Its health check gets port 0, a free port the operating
 * system picks, never the default 8081 that the Compose stack's worker publishes; a test can set
 * its own.
 */
function startWorker(environment: Record<string, string>) {
  const child = spawn(process.execPath, [mainPath], {
    env: {
      PATH: process.env['PATH'],
      CREWBOARD_WORKER_HEALTH_HOST: '127.0.0.1',
      CREWBOARD_WORKER_HEALTH_PORT: '0',
      CREWBOARD_DATABASE_URL: db.workerUrl,
      CREWBOARD_REPOS_DIR: reposDir,
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const waitFor = (text: string, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`The worker never logged "${text}". Output:\n${output}`));
      }, timeoutMs);
      const check = (): void => {
        if (output.includes(text)) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on('data', check);
      child.stderr.on('data', check);
      check();
    });
  // pino writes whole lines, so a host name is never split across two chunks.
  child.stdout.on('data', (chunk: Buffer) => {
    output += scrub(chunk.toString('utf8'));
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += scrub(chunk.toString('utf8'));
  });
  const exited = new Promise<Exit>((resolve) => {
    child.once('exit', (code) => {
      resolve({ code, output });
    });
  });
  return { child, waitFor, exited, output: () => output };
}

function logLines(output: string): Record<string, unknown>[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Asks the health check on the port the worker logged at startup, which reports RUNNING. */
async function expectHealthy(output: string): Promise<void> {
  const started = logLines(output).find((line) => line['msg'] === 'worker started');
  const port = started?.['health_port'];
  expect(port, 'the worker logs the port its health check bound').toEqual(expect.any(Number));
  // run() moves the worker to RUNNING just after the 'worker started' line is written.
  await vi.waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${String(port)}/healthz`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok', worker: 'RUNNING' });
    },
    { timeout: 10_000, interval: 200 },
  );
}

/** Scrapes /metrics on the same port, which includes the outbox lag while the dispatcher runs. */
async function expectMetricsWithLag(output: string): Promise<void> {
  const started = logLines(output).find((line) => line['msg'] === 'worker started');
  const response = await fetch(`http://127.0.0.1:${String(started?.['health_port'])}/metrics`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
  const text = await response.text();
  expect(text).toContain('service_name="crewboard-worker"');
  expect(text).toContain('crewboard_outbox_lag_seconds');
}

/** Holds a loopback port open, as another process would, and resolves with its number. */
async function takePort(): Promise<{
  readonly port: number;
  readonly release: () => Promise<void>;
}> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  // listen() on a TCP host and port always reports an AddressInfo object, never a pipe name.
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    release: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

describe('worker process', () => {
  // Windows has no signals: Node's kill('SIGTERM') ends the process at once, so the graceful
  // path cannot run there. CI runs this test on Linux.
  it.skipIf(process.platform === 'win32')(
    'connects to Temporal from its environment, runs a workflow, and stops cleanly on SIGTERM',
    async () => {
      const taskQueue = uniqueTaskQueue();
      const worker = startWorker({
        CREWBOARD_TEMPORAL_ADDRESS: temporalAddress,
        CREWBOARD_TEMPORAL_TASK_QUEUE: taskQueue,
      });
      const connection = await Connection.connect({ address: temporalAddress });
      try {
        await worker.waitFor('worker started', 30_000);
        await expectHealthy(worker.output());
        await expectMetricsWithLag(worker.output());
        const client = new Client({ connection, identity: testClientIdentity });
        // The project is in no database, so the workflow makes its repository and then fails to
        // record it: both activities have run, on the real git and Postgres.
        const failure: unknown = await client.workflow
          .execute(provisionRepository, {
            taskQueue,
            workflowId: uniqueTaskQueue(),
            args: [
              {
                orgId: '01900000-0000-7000-8000-000000000001',
                projectId: '01900000-0000-7000-8000-000000000002',
                seed: null,
                createdAtEpochMs: 1_800_000_000_000,
                traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
              },
            ],
          })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(WorkflowFailedError);
        expect((failure as WorkflowFailedError).cause?.cause).toMatchObject({
          type: 'ProjectNotFound',
        });

        worker.child.kill('SIGTERM');
        const exit = await worker.exited;
        expect(exit.code).toBe(0);

        const lines = logLines(exit.output);
        expect(lines.map((line) => line['msg'])).toEqual(
          expect.arrayContaining([
            'the outbox dispatcher started',
            'worker started',
            'repository created',
            'shutting down',
            'worker stopped',
          ]),
        );
        expect(lines.find((line) => line['msg'] === 'the outbox dispatcher started')).toMatchObject(
          {
            consumers: [
              'repository-provisioner',
              'stage-job-completer',
              'pipeline-starter',
              'review-signaller',
              'planner-starter',
              'import-starter',
              'summary-starter',
            ],
          },
        );
        expect(lines.find((line) => line['msg'] === 'worker started')).toMatchObject({
          workflow_bundle: 'built from source',
        });
        // The activity's own log line came through Temporal's Runtime logger into pino.
        expect(lines.find((line) => line['msg'] === 'repository created')).toMatchObject({
          sdk_component: 'activity',
          task_queue: taskQueue,
          pid: worker.child.pid,
        });
      } finally {
        worker.child.kill('SIGKILL');
        await connection.close();
      }
    },
    60_000,
  );

  it('exits when Temporal cannot be reached', async () => {
    // Nothing listens on port 1, so the connection fails at once.
    const worker = startWorker({ CREWBOARD_TEMPORAL_ADDRESS: '127.0.0.1:1' });
    try {
      const exit = await worker.exited;
      expect(exit.code).toBe(1);
      expect(exit.output).toContain('could not connect to Temporal');
      expect(exit.output).not.toContain('worker started');
    } finally {
      worker.child.kill('SIGKILL');
    }
  }, 60_000);

  it('exits cleanly when its health port is already taken', async () => {
    // Temporal is reachable, so before the fix the worker held a connection when the health
    // check failed, and closing it crashed the process with IllegalStateError.
    const taken = await takePort();
    const worker = startWorker({
      CREWBOARD_TEMPORAL_ADDRESS: temporalAddress,
      CREWBOARD_WORKER_HEALTH_PORT: String(taken.port),
    });
    try {
      const exit = await worker.exited;
      expect(exit.code).toBe(1);
      const fatal = logLines(exit.output).find(
        (line) => line['msg'] === 'could not start the health check',
      );
      expect(fatal, `a fatal log line names the failure. Output:\n${exit.output}`).toMatchObject({
        health_port: taken.port,
        err: { code: 'EADDRINUSE' },
      });
      expect(exit.output).not.toContain('IllegalStateError');
      expect(exit.output).not.toContain('worker started');
    } finally {
      worker.child.kill('SIGKILL');
      await taken.release();
    }
  }, 30_000);

  it('refuses to start as a superuser, before connecting to Temporal', async () => {
    const worker = startWorker({
      CREWBOARD_TEMPORAL_ADDRESS: temporalAddress,
      CREWBOARD_DATABASE_URL: db.ownerUrl,
    });
    try {
      const exit = await worker.exited;
      expect(exit.code).toBe(1);
      const fatal = logLines(exit.output).find((line) =>
        String(line['msg']).includes('is a superuser'),
      );
      expect(fatal?.['bypasses'], `a log line names the bypass. Output:\n${exit.output}`).toContain(
        'superuser',
      );
      expect(exit.output).not.toContain('could not connect to Temporal');
      expect(exit.output).not.toContain('worker started');
    } finally {
      worker.child.kill('SIGKILL');
    }
  }, 60_000);

  it('refuses to start when it cannot write to the repositories folder', async () => {
    const notAFolder = join(reposDir, 'not-a-folder');
    await writeFile(notAFolder, '');
    const worker = startWorker({
      CREWBOARD_TEMPORAL_ADDRESS: temporalAddress,
      CREWBOARD_REPOS_DIR: notAFolder,
    });
    try {
      const exit = await worker.exited;
      expect(exit.code).toBe(1);
      expect(
        logLines(exit.output).find((line) => line['reason'] === 'not-writable')?.['msg'],
        `Output:\n${exit.output}`,
      ).toBe('cannot write to the repositories folder, CREWBOARD_REPOS_DIR');
      expect(exit.output).not.toContain('worker started');
    } finally {
      worker.child.kill('SIGKILL');
    }
  }, 60_000);

  it('exits with the names of invalid variables', async () => {
    const worker = startWorker({ CREWBOARD_SHUTDOWN_TIMEOUT_MS: 'soon' });
    const exit = await worker.exited;
    expect(exit.code).toBe(1);
    expect(exit.output).toContain('CREWBOARD_SHUTDOWN_TIMEOUT_MS');
  }, 30_000);
});
