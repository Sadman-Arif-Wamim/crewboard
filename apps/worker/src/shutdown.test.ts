import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shutDown } from './shutdown.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shutDown', () => {
  it('stops the worker, then closes the connection, then flushes telemetry', async () => {
    const calls: string[] = [];
    const outcome = await shutDown(
      {
        stopWorker: () => {
          calls.push('stopWorker');
          return Promise.resolve();
        },
        closeConnection: () => {
          calls.push('closeConnection');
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
    expect(calls).toEqual(['stopWorker', 'closeConnection', 'flushTelemetry']);
  });

  it('waits for the connection to close before flushing telemetry', async () => {
    const calls: string[] = [];
    let finishClosing = (): void => undefined;
    const outcome = shutDown(
      {
        stopWorker: () => Promise.resolve(),
        closeConnection: () =>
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

  it('waits for in-flight activities to drain before closing the connection', async () => {
    const calls: string[] = [];
    let finishDraining = (): void => undefined;
    const outcome = shutDown(
      {
        stopWorker: () =>
          new Promise<void>((resolve) => {
            finishDraining = () => {
              calls.push('drained');
              resolve();
            };
          }),
        closeConnection: () => {
          calls.push('closeConnection');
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
    expect(calls).toEqual(['drained', 'closeConnection']);
  });

  it('gives up when a step takes longer than the timeout', async () => {
    const closeConnection = vi.fn(() => Promise.resolve());
    const flushTelemetry = vi.fn(() => Promise.resolve());
    const outcome = shutDown(
      { stopWorker: () => new Promise<void>(() => undefined), closeConnection, flushTelemetry },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toBe('timed-out');
    expect(closeConnection).not.toHaveBeenCalled();
    expect(flushTelemetry).not.toHaveBeenCalled();
  });

  it('clears its timer once shutdown is done', async () => {
    await shutDown(
      {
        stopWorker: () => Promise.resolve(),
        closeConnection: () => Promise.resolve(),
        flushTelemetry: () => Promise.resolve(),
      },
      1_000,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
