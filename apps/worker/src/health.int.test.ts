import { describe, expect, it } from 'vitest';
import { startHealthServer, type WorkerState } from './health.ts';

// The health server over a real loopback socket, on a port the operating system picks.

function healthUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}/healthz`;
}

describe('startHealthServer', () => {
  it('reports the worker state as it changes', async () => {
    let state: WorkerState = 'INITIALIZED';
    const server = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      workerState: () => state,
    });
    try {
      const starting = await fetch(healthUrl(server.port), { signal: AbortSignal.timeout(5_000) });
      expect(starting.status).toBe(503);
      expect(starting.headers.get('content-type')).toBe('application/problem+json');
      expect(await starting.json()).toMatchObject({ worker: 'INITIALIZED' });

      state = 'RUNNING';
      const running = await fetch(healthUrl(server.port), { signal: AbortSignal.timeout(5_000) });
      expect(running.status).toBe(200);
      expect(running.headers.get('cache-control')).toBe('no-store');
      expect(await running.json()).toEqual({ status: 'ok', worker: 'RUNNING' });
    } finally {
      await server.close();
    }
  });

  it('stops answering once closed', async () => {
    const server = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      workerState: () => 'RUNNING',
    });
    await server.close();
    await expect(
      fetch(healthUrl(server.port), { signal: AbortSignal.timeout(5_000) }),
    ).rejects.toThrow();
  });

  it('rejects when its port is already taken', async () => {
    const first = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      workerState: () => 'RUNNING',
    });
    try {
      await expect(
        startHealthServer({ host: '127.0.0.1', port: first.port, workerState: () => 'RUNNING' }),
      ).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.close();
    }
  });
});
