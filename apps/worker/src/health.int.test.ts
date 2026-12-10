import { describe, expect, it } from 'vitest';
import { startHealthServer, type WorkerState } from './health.ts';

// The health server over a real loopback socket, on a port the operating system picks.

function healthUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}/healthz`;
}

/** For tests about the health check: metrics that are always empty. */
const noMetrics = { metrics: () => Promise.resolve(''), onMetricsError: () => undefined };

describe('startHealthServer', () => {
  it('reports the worker state as it changes', async () => {
    let state: WorkerState = 'INITIALIZED';
    const server = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      workerState: () => state,
      ...noMetrics,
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
      ...noMetrics,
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
      ...noMetrics,
    });
    try {
      await expect(
        startHealthServer({
          host: '127.0.0.1',
          port: first.port,
          workerState: () => 'RUNNING',
          ...noMetrics,
        }),
      ).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.close();
    }
  });

  it('serves the metrics text at /metrics, and a 503 when it cannot be read', async () => {
    const errors: unknown[] = [];
    const failure = new Error('example collection failure');
    let reading: () => Promise<string> = () => Promise.resolve('example_metric 1\n');
    const server = await startHealthServer({
      host: '127.0.0.1',
      port: 0,
      workerState: () => 'RUNNING',
      metrics: () => reading(),
      onMetricsError: (error) => errors.push(error),
    });
    const metricsUrl = `http://127.0.0.1:${String(server.port)}/metrics`;
    try {
      const scraped = await fetch(metricsUrl, { signal: AbortSignal.timeout(5_000) });
      expect(scraped.status).toBe(200);
      expect(scraped.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
      expect(await scraped.text()).toBe('example_metric 1\n');

      const head = await fetch(metricsUrl, { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');

      reading = () => Promise.reject(failure);
      const failed = await fetch(metricsUrl, { signal: AbortSignal.timeout(5_000) });
      expect(failed.status).toBe(503);
      expect(errors).toEqual([failure]);
    } finally {
      await server.close();
    }
  });
});
