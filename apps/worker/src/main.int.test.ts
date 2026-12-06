import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { describe, expect, it } from 'vitest';
import { exampleTicketId, testClientIdentity, uniqueTaskQueue } from './test-support/temporal.ts';
import { examplePipeline } from './workflows/example-pipeline.ts';

// Runs against the Compose stack's Temporal server, which CI starts; set
// CREWBOARD_TEMPORAL_ADDRESS to use another one.
const temporalAddress = process.env['CREWBOARD_TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233';
const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));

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

function startWorker(environment: Record<string, string>) {
  const child = spawn(process.execPath, [mainPath], {
    env: { PATH: process.env['PATH'], ...environment },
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
  return { child, waitFor, exited };
}

function logLines(output: string): Record<string, unknown>[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('worker process', () => {
  // Windows has no signals: Node's kill('SIGTERM') ends the process at once, so the graceful
  // path cannot run there. CI runs this test on Linux.
  it.skipIf(process.platform === 'win32')(
    'connects to Temporal from its environment, runs the pipeline, and stops cleanly on SIGTERM',
    async () => {
      const taskQueue = uniqueTaskQueue();
      const worker = startWorker({
        CREWBOARD_TEMPORAL_ADDRESS: temporalAddress,
        CREWBOARD_TEMPORAL_TASK_QUEUE: taskQueue,
      });
      const connection = await Connection.connect({ address: temporalAddress });
      try {
        await worker.waitFor('worker started', 30_000);
        const client = new Client({ connection, identity: testClientIdentity });
        const handle = await client.workflow.start(examplePipeline, {
          taskQueue,
          workflowId: uniqueTaskQueue(),
          args: [{ ticketId: exampleTicketId }],
        });

        // A real server does not skip time, so wait only until the stage has run and the
        // cooldown timer has started.
        const deadlineMs = Date.now() + 20_000;
        let timerStarted = false;
        while (!timerStarted && Date.now() < deadlineMs) {
          const events = (await handle.fetchHistory()).events ?? [];
          timerStarted = events.some((event) => event.timerStartedEventAttributes);
          if (!timerStarted) {
            await delay(200);
          }
        }
        await handle.terminate('test finished');
        expect(timerStarted).toBe(true);

        worker.child.kill('SIGTERM');
        const exit = await worker.exited;
        expect(exit.code).toBe(0);

        const lines = logLines(exit.output);
        expect(lines.map((line) => line['msg'])).toEqual(
          expect.arrayContaining([
            'worker started',
            'stage started',
            'shutting down',
            'worker stopped',
          ]),
        );
        // The activity's own log line came through Temporal's Runtime logger into pino.
        expect(lines.find((line) => line['msg'] === 'stage started')).toMatchObject({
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

  it('exits with the names of invalid variables', async () => {
    const worker = startWorker({ CREWBOARD_SHUTDOWN_TIMEOUT_MS: 'soon' });
    const exit = await worker.exited;
    expect(exit.code).toBe(1);
    expect(exit.output).toContain('CREWBOARD_SHUTDOWN_TIMEOUT_MS');
  }, 30_000);
});
