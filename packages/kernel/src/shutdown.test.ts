import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runShutdown, type ShutdownLog, type ShutdownStep } from './shutdown.ts';

interface LogLine {
  readonly level: 'info' | 'error';
  readonly fields: Readonly<Record<string, unknown>>;
  readonly message: string;
}

function recordingLog(): { readonly log: ShutdownLog; readonly lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    log: {
      info: (fields, message) => {
        lines.push({ level: 'info', fields, message });
      },
      error: (fields, message) => {
        lines.push({ level: 'error', fields, message });
      },
    },
  };
}

function step(name: string, calls: string[]): ShutdownStep {
  return {
    name,
    run: () => {
      calls.push(name);
      return Promise.resolve();
    },
  };
}

/** A step that settles only when the test says so. */
function heldStep(name: string): {
  readonly step: ShutdownStep;
  readonly finish: () => void;
  readonly fail: (error: unknown) => void;
} {
  let finish = (): void => undefined;
  let fail: (error: unknown) => void = () => undefined;
  return {
    step: {
      name,
      run: () =>
        new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    },
    finish: () => {
      finish();
    },
    fail: (error) => {
      fail(error);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runShutdown', () => {
  it('runs every step in order and reports that it stopped', async () => {
    const calls: string[] = [];
    const { log } = recordingLog();
    const result = await runShutdown(
      [step('first', calls), step('second', calls), step('third', calls)],
      { graceMs: 1_000, log },
    );
    expect(result).toEqual({ kind: 'stopped' });
    expect(calls).toEqual(['first', 'second', 'third']);
  });

  it('starts a step only once the one before it has settled', async () => {
    const calls: string[] = [];
    const held = heldStep('first');
    const result = runShutdown([held.step, step('second', calls)], {
      graceMs: 1_000,
      log: recordingLog().log,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    held.finish();
    await expect(result).resolves.toEqual({ kind: 'stopped' });
    expect(calls).toEqual(['second']);
  });

  it('logs each step once when it finishes', async () => {
    const { log, lines } = recordingLog();
    await runShutdown([step('first', []), step('second', [])], { graceMs: 1_000, log });
    expect(lines).toEqual([
      { level: 'info', fields: { step: 'first' }, message: 'shutdown step finished' },
      { level: 'info', fields: { step: 'second' }, message: 'shutdown step finished' },
    ]);
  });

  it('stops when the grace time runs out and names the step in progress', async () => {
    const calls: string[] = [];
    const { log, lines } = recordingLog();
    const held = heldStep('second');
    const result = runShutdown([step('first', calls), held.step, step('third', calls)], {
      graceMs: 1_000,
      log,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(lines).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ kind: 'timed-out', step: 'second' });
    expect(calls).toEqual(['first']);
    expect(lines.at(-1)).toEqual({
      level: 'error',
      fields: { step: 'second', grace_ms: 1_000 },
      message: 'shutdown step timed out',
    });
  });

  it('counts the grace time across the whole sequence, not per step', async () => {
    const first = heldStep('first');
    const second = heldStep('second');
    const result = runShutdown([first.step, second.step], {
      graceMs: 1_000,
      log: recordingLog().log,
    });
    await vi.advanceTimersByTimeAsync(600);
    first.finish();
    await vi.advanceTimersByTimeAsync(400);
    await expect(result).resolves.toEqual({ kind: 'timed-out', step: 'second' });
  });

  it('logs nothing more when a timed-out step settles later', async () => {
    const { log, lines } = recordingLog();
    const held = heldStep('stuck');
    const result = runShutdown([held.step], { graceMs: 1_000, log });
    await vi.advanceTimersByTimeAsync(1_000);
    await result;
    held.fail(new Error('too late'));
    await vi.advanceTimersByTimeAsync(0);
    expect(lines).toHaveLength(1);
  });

  it('runs the remaining steps after a failure and reports the first failure', async () => {
    const calls: string[] = [];
    const { log, lines } = recordingLog();
    const firstError = new Error('could not drain');
    const secondError = new Error('could not close');
    const result = await runShutdown(
      [
        { name: 'drain', run: () => Promise.reject(firstError) },
        { name: 'close', run: () => Promise.reject(secondError) },
        step('flush', calls),
      ],
      { graceMs: 1_000, log },
    );
    expect(result).toEqual({ kind: 'failed', step: 'drain', error: firstError });
    expect(calls).toEqual(['flush']);
    expect(lines).toEqual([
      {
        level: 'error',
        fields: { step: 'drain', err: firstError },
        message: 'shutdown step failed',
      },
      {
        level: 'error',
        fields: { step: 'close', err: secondError },
        message: 'shutdown step failed',
      },
      { level: 'info', fields: { step: 'flush' }, message: 'shutdown step finished' },
    ]);
  });

  it('reports a step that throws synchronously as failed, without rejecting', async () => {
    const calls: string[] = [];
    const error = new Error('thrown before any promise');
    const result = await runShutdown(
      [
        {
          name: 'throws',
          run: () => {
            throw error;
          },
        },
        step('after', calls),
      ],
      { graceMs: 1_000, log: recordingLog().log },
    );
    expect(result).toEqual({ kind: 'failed', step: 'throws', error });
    expect(calls).toEqual(['after']);
  });

  it('reports a timeout over an earlier failure, since steps were left undone', async () => {
    const held = heldStep('stuck');
    const result = runShutdown(
      [{ name: 'fails', run: () => Promise.reject(new Error('failed')) }, held.step],
      { graceMs: 1_000, log: recordingLog().log },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ kind: 'timed-out', step: 'stuck' });
  });

  it('stops at once when there are no steps', async () => {
    const { log, lines } = recordingLog();
    await expect(runShutdown([], { graceMs: 1_000, log })).resolves.toEqual({ kind: 'stopped' });
    expect(lines).toEqual([]);
  });

  it('clears its timer once shutdown is done', async () => {
    await runShutdown([step('only', [])], { graceMs: 1_000, log: recordingLog().log });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer after a failure', async () => {
    await runShutdown([{ name: 'fails', run: () => Promise.reject(new Error('failed')) }], {
      graceMs: 1_000,
      log: recordingLog().log,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
