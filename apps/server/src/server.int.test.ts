import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPool, pingDatabase } from '@crewboard/db';
import { describe, expect, it } from 'vitest';
import { buildServer } from './server.ts';

// Runs against the Compose stack. CI sets CREWBOARD_DATABASE_URL to its placeholder credentials.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
if (databaseUrl === undefined) {
  throw new Error('Set CREWBOARD_DATABASE_URL to run the server integration tests.');
}

const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));
const testPort = 18_080;

interface Exit {
  readonly code: number | null;
  readonly output: string;
}

describe('server against real Postgres', () => {
  it('is ready when the database is reachable', async () => {
    const pool = createPool({
      connectionString: databaseUrl,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
    const server = await buildServer(
      { logLevel: 'silent' },
      { checkDatabase: (signal) => pingDatabase(pool, signal) },
    );
    try {
      const response = await server.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(200);
    } finally {
      await server.close();
      await pool.end();
    }
  });

  it('starts, serves requests, and stops cleanly on SIGTERM', async () => {
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: databaseUrl,
        CREWBOARD_PORT: String(testPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const listening = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`The server did not start. Output:\n${output}`));
      }, 15_000);
      const onData = (chunk: Buffer): void => {
        output += chunk.toString('utf8');
        if (output.includes('Server listening')) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
    });
    const exited = new Promise<Exit>((resolve) => {
      child.once('exit', (code) => {
        resolve({ code, output });
      });
    });

    try {
      await listening;
      const ready = await fetch(`http://127.0.0.1:${String(testPort)}/readyz`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(ready.status).toBe(200);

      child.kill('SIGTERM');
      const exit = await exited;
      expect(exit.code).toBe(0);
      expect(exit.output).toContain('shutting down');
      expect(exit.output).toContain('server stopped');
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});
