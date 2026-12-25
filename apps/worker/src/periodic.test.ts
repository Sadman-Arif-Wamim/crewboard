import { describe, expect, it } from 'vitest';
import { startPeriodic } from './periodic.ts';

describe('startPeriodic', () => {
  it('runs at once and after every wait, also after a run that failed', async () => {
    const errors: string[] = [];
    let runs = 0;
    const twice = Promise.withResolvers<undefined>();
    const loop = startPeriodic(
      {
        run: () => {
          runs += 1;
          return runs === 1 ? Promise.reject(new Error('Example fault.')) : Promise.resolve();
        },
        sleep: (_durationMs, signal) => {
          if (runs < 2) {
            return Promise.resolve();
          }
          twice.resolve(undefined);
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(new Error('stopped'));
            });
          });
        },
        log: { error: (_details, message) => errors.push(message) },
      },
      { name: 'example', intervalMs: 1_000 },
    );
    await twice.promise;
    await loop.stop();
    expect(runs).toBe(2);
    expect(errors).toEqual(['example failed; retrying at the next run']);
  });

  it('stops rather than spin when its timer fails', async () => {
    const errors: string[] = [];
    const failed = Promise.withResolvers<undefined>();
    let runs = 0;
    const loop = startPeriodic(
      {
        run: () => {
          runs += 1;
          return Promise.resolve();
        },
        sleep: () => Promise.reject(new Error('Example timer fault.')),
        log: {
          error: (_details, message) => {
            errors.push(message);
            failed.resolve(undefined);
          },
        },
      },
      { name: 'example', intervalMs: 1_000 },
    );
    await failed.promise;
    await loop.stop();
    expect(runs).toBe(1);
    expect(errors).toEqual(['example stopped: its timer failed']);
  });
});
