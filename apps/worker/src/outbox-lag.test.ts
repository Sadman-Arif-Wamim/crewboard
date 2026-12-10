import { describe, expect, it } from 'vitest';
import { outboxLagReader } from './outbox-lag.ts';

function aReader(lagSeconds: () => Promise<number>) {
  const warnings: { details: Record<string, unknown>; message: string }[] = [];
  const read = outboxLagReader({
    lagSeconds,
    log: { warn: (details, message) => warnings.push({ details, message }) },
  });
  return { read, warnings };
}

describe('outboxLagReader', () => {
  it('reports the lag the database measured', async () => {
    const { read, warnings } = aReader(() => Promise.resolve(12.5));
    expect(await read()).toBe(12.5);
    expect(warnings).toEqual([]);
  });

  it('never reports a negative lag', async () => {
    const { read } = aReader(() => Promise.resolve(-0.001));
    expect(await read()).toBe(0);
  });

  it('leaves a failed reading out, logging it once', async () => {
    const error = new Error('example connection refused');
    const { read, warnings } = aReader(() => Promise.reject(error));
    expect(await read()).toBeUndefined();
    expect(warnings).toEqual([
      {
        details: { err: error },
        message: 'could not read the outbox lag; leaving it out of this scrape',
      },
    ]);
  });
});
