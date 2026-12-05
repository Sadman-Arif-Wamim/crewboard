import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPool, pingDatabase } from '@crewboard/db';
import { describe, expect, it } from 'vitest';
import { buildServer } from './server.ts';

// Runs against the Compose stack. CI sets both URLs to the stack's placeholder credentials:
// CREWBOARD_DATABASE_URL for crewboard_app, CREWBOARD_MIGRATION_DATABASE_URL for the superuser.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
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

  it('refuses to start when connected as a superuser', async () => {
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: superuserUrl,
        CREWBOARD_PORT: String(testPort + 1),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
    });

    expect(code).toBe(1);
    expect(output).toContain('is a superuser');
    expect(output).toContain('Connect as the crewboard_app role instead.');
    expect(output).not.toContain('Server listening');
  }, 30_000);

  it('retries an unreachable database, then exits after the startup timeout', async () => {
    // Nothing listens on port 1, so every attempt fails at once.
    const unreachableUrl = new URL(databaseUrl);
    unreachableUrl.port = '1';
    const startedAtMs = Date.now();
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: unreachableUrl.href,
        CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '2000',
        CREWBOARD_PORT: String(testPort + 2),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
    });

    expect(code).toBe(1);
    expect(output.match(/not reachable yet; retrying/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(output).toContain('refusing to start');
    expect(output).not.toContain('Server listening');
    expect(Date.now() - startedAtMs).toBeLessThan(15_000);
    expect(output).not.toContain('dev-only-app-password');
  }, 30_000);
});
