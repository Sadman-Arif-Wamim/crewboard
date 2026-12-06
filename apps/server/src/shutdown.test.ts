import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shutDown } from './shutdown.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shutDown', () => {
  it('stops the server, then background work, then closes the pool, then flushes telemetry', async () => {
    const calls: string[] = [];
    const outcome = await shutDown(
      {
        stopServer: () => {
          calls.push('stopServer');
          return Promise.resolve();
        },
        stopBackgroundWork: () => {
          calls.push('stopBackgroundWork');
          return Promise.resolve();
        },
        closePool: () => {
          calls.push('closePool');
          return Promise.resolve();
        },
        flushTelemetry: () => {
          calls.push('flushTelemetry');
          return Promise.resolve();
        },
      },
      1_000,
    );
    expect(outcome).toBe('stopped');
    expect(calls).toEqual(['stopServer', 'stopBackgroundWork', 'closePool', 'flushTelemetry']);
  });

  it('waits for the pool to close before flushing telemetry', async () => {
    const calls: string[] = [];
    let finishClosing = (): void => undefined;
    const outcome = shutDown(
      {
        stopServer: () => Promise.resolve(),
        stopBackgroundWork: () => Promise.resolve(),
        closePool: () =>
          new Promise<void>((resolve) => {
            finishClosing = () => {
              calls.push('closed');
              resolve();
            };
          }),
        flushTelemetry: () => {
          calls.push('flushTelemetry');
          return Promise.resolve();
        },
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    finishClosing();
    await expect(outcome).resolves.toBe('stopped');
    expect(calls).toEqual(['closed', 'flushTelemetry']);
  });

  it('waits for the server to drain before closing the pool', async () => {
    const calls: string[] = [];
    let finishDraining = (): void => undefined;
    const outcome = shutDown(
      {
        stopServer: () =>
          new Promise<void>((resolve) => {
            finishDraining = () => {
              calls.push('drained');
              resolve();
            };
          }),
        stopBackgroundWork: () => Promise.resolve(),
        closePool: () => {
          calls.push('closePool');
          return Promise.resolve();
        },
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    finishDraining();
    await expect(outcome).resolves.toBe('stopped');
    expect(calls).toEqual(['drained', 'closePool']);
  });

  it('stops background work before closing the pool it uses', async () => {
    const calls: string[] = [];
    let finishStopping = (): void => undefined;
    const outcome = shutDown(
      {
        stopServer: () => Promise.resolve(),
        stopBackgroundWork: () =>
          new Promise<void>((resolve) => {
            finishStopping = () => {
              calls.push('stopped');
              resolve();
            };
          }),
        closePool: () => {
          calls.push('closePool');
          return Promise.resolve();
        },
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    finishStopping();
    await expect(outcome).resolves.toBe('stopped');
    expect(calls).toEqual(['stopped', 'closePool']);
  });

  it('gives up when a step takes longer than the timeout', async () => {
    const closePool = vi.fn(() => Promise.resolve());
    const flushTelemetry = vi.fn(() => Promise.resolve());
    const outcome = shutDown(
      {
        stopServer: () => new Promise<void>(() => undefined),
        stopBackgroundWork: () => Promise.resolve(),
        closePool,
        flushTelemetry,
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toBe('timed-out');
    expect(closePool).not.toHaveBeenCalled();
    expect(flushTelemetry).not.toHaveBeenCalled();
  });

  it('clears its timer once shutdown is done', async () => {
    await shutDown(
      {
        stopServer: () => Promise.resolve(),
        stopBackgroundWork: () => Promise.resolve(),
        closePool: () => Promise.resolve(),
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
