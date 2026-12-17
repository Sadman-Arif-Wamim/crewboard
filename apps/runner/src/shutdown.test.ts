import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shutDown } from './shutdown.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shutDown', () => {
  it('flushes telemetry only once the job in flight is settled', async () => {
    const calls: string[] = [];
    let settle = (): void => undefined;
    const outcome = shutDown(
      {
        stopClaiming: () =>
          new Promise<void>((resolve) => {
            settle = () => {
              calls.push('settled');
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
    settle();
    await expect(outcome).resolves.toBe('stopped');
    expect(calls).toEqual(['settled', 'flushTelemetry']);
  });

  it('gives up when a step outlasts the timeout', async () => {
    const outcome = shutDown(
      { stopClaiming: () => new Promise(() => undefined), flushTelemetry: () => Promise.resolve() },
      1_000,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toBe('timed-out');
  });
});
