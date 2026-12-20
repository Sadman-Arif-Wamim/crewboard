import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shutDown } from './shutdown.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shutDown', () => {
  it('stops deleting old progress, notifications and the dispatcher, closes the client, stops the worker and the health check, closes the connection and the pool, then flushes telemetry', async () => {
    const calls: string[] = [];
    const outcome = await shutDown(
      {
        stopProgressRetention: () => {
          calls.push('stopProgressRetention');
          return Promise.resolve();
        },
        stopNotifications: () => {
          calls.push('stopNotifications');
          return Promise.resolve();
        },
        stopDispatcher: () => {
          calls.push('stopDispatcher');
          return Promise.resolve();
        },
        closeClient: () => {
          calls.push('closeClient');
          return Promise.resolve();
        },
        stopWorker: () => {
          calls.push('stopWorker');
          return Promise.resolve();
        },
        stopHealthChecks: () => {
          calls.push('stopHealthChecks');
          return Promise.resolve();
        },
        closeConnection: () => {
          calls.push('closeConnection');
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
    expect(calls).toEqual([
      'stopProgressRetention',
      'stopNotifications',
      'stopDispatcher',
      'closeClient',
      'stopWorker',
      'stopHealthChecks',
      'closeConnection',
      'closePool',
      'flushTelemetry',
    ]);
  });

  it('keeps the health check open until the worker has drained', async () => {
    const calls: string[] = [];
    let finishDraining = (): void => undefined;
    const outcome = shutDown(
      {
        stopProgressRetention: () => Promise.resolve(),
        stopNotifications: () => Promise.resolve(),
        stopDispatcher: () => Promise.resolve(),
        closeClient: () => Promise.resolve(),
        stopWorker: () =>
          new Promise<void>((resolve) => {
            finishDraining = () => {
              calls.push('drained');
              resolve();
            };
          }),
        stopHealthChecks: () => {
          calls.push('stopHealthChecks');
          return Promise.resolve();
        },
        closeConnection: () => Promise.resolve(),
        closePool: () => Promise.resolve(),
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    finishDraining();
    await expect(outcome).resolves.toBe('stopped');
    expect(calls).toEqual(['drained', 'stopHealthChecks']);
  });

  it('waits for the connection to close before flushing telemetry', async () => {
    const calls: string[] = [];
    let finishClosing = (): void => undefined;
    const outcome = shutDown(
      {
        stopProgressRetention: () => Promise.resolve(),
        stopNotifications: () => Promise.resolve(),
        stopDispatcher: () => Promise.resolve(),
        closeClient: () => Promise.resolve(),
        stopWorker: () => Promise.resolve(),
        stopHealthChecks: () => Promise.resolve(),
        closeConnection: () =>
          new Promise<void>((resolve) => {
            finishClosing = () => {
              calls.push('closed');
              resolve();
            };
          }),
        closePool: () => Promise.resolve(),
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

  it('waits for in-flight activities to drain before closing the connection', async () => {
    const calls: string[] = [];
    let finishDraining = (): void => undefined;
    const outcome = shutDown(
      {
        stopProgressRetention: () => Promise.resolve(),
        stopNotifications: () => Promise.resolve(),
        stopDispatcher: () => Promise.resolve(),
        closeClient: () => Promise.resolve(),
        stopWorker: () =>
          new Promise<void>((resolve) => {
            finishDraining = () => {
              calls.push('drained');
              resolve();
            };
          }),
        stopHealthChecks: () => Promise.resolve(),
        closeConnection: () => {
          calls.push('closeConnection');
          return Promise.resolve();
        },
        closePool: () => Promise.resolve(),
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    finishDraining();
    await expect(outcome).resolves.toBe('stopped');
    expect(calls).toEqual(['drained', 'closeConnection']);
  });

  it('gives up when a step takes longer than the timeout', async () => {
    const closeConnection = vi.fn(() => Promise.resolve());
    const closePool = vi.fn(() => Promise.resolve());
    const flushTelemetry = vi.fn(() => Promise.resolve());
    const outcome = shutDown(
      {
        stopProgressRetention: () => Promise.resolve(),
        stopNotifications: () => Promise.resolve(),
        stopDispatcher: () => Promise.resolve(),
        closeClient: () => Promise.resolve(),
        stopWorker: () => new Promise<void>(() => undefined),
        stopHealthChecks: () => Promise.resolve(),
        closeConnection,
        closePool,
        flushTelemetry,
      },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toBe('timed-out');
    expect(closeConnection).not.toHaveBeenCalled();
    expect(closePool).not.toHaveBeenCalled();
    expect(flushTelemetry).not.toHaveBeenCalled();
  });

  it('clears its timer once shutdown is done', async () => {
    await shutDown(
      {
        stopProgressRetention: () => Promise.resolve(),
        stopNotifications: () => Promise.resolve(),
        stopDispatcher: () => Promise.resolve(),
        closeClient: () => Promise.resolve(),
        stopWorker: () => Promise.resolve(),
        stopHealthChecks: () => Promise.resolve(),
        closeConnection: () => Promise.resolve(),
        closePool: () => Promise.resolve(),
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
