import { describe, expect, it } from 'vitest';
import {
  checkSetup,
  maxRefusedAddresses,
  maxSetupOutputTailLength,
  type FailedSetup,
} from './run-setup.ts';

const failed: FailedSetup = {
  ...{ status: 'failed', exitCode: 1, durationMs: 900, outputTail: 'npm error 403\n' },
  refusedAddresses: ['registry.example.com:443'],
};
const refusalOf = (setup: Parameters<typeof checkSetup>[0]) => {
  const checked = checkSetup(setup);
  return checked.ok ? undefined : checked.error.message;
};

describe('checkSetup', () => {
  it('keeps a setup as it was given', () => {
    for (const setup of [
      { status: 'passed', durationMs: 0 },
      failed,
      { ...failed, exitCode: null },
      { ...failed, outputTail: 'x'.repeat(maxSetupOutputTailLength) },
      { status: 'timed_out', durationMs: 600_000, outputTail: '', refusedAddresses: [] },
    ] as const) {
      expect(checkSetup(setup)).toEqual({ ok: true, value: setup });
    }
  });

  it('refuses times, exit codes and output that cannot be right', () => {
    const time = 'setup.duration_ms must be a whole number, 0 or more.';
    expect(refusalOf({ status: 'passed', durationMs: -1 })).toBe(time);
    expect(refusalOf({ ...failed, durationMs: 0.5 })).toBe(time);
    expect(refusalOf({ ...failed, exitCode: 0.5 })).toBe(
      'setup.exit_code must be a whole number or null.',
    );
    expect(refusalOf({ ...failed, outputTail: 'x'.repeat(maxSetupOutputTailLength + 1) })).toBe(
      'setup.output_tail must be at most 16384 characters.',
    );
    expect(refusalOf({ ...failed, outputTail: 'bell \u0007' })).toBe(
      'setup.output_tail must not hold control characters other than \\n and \\t.',
    );
  });

  it('refuses too many addresses, one named twice, and what is no address', () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, at) => `host-${String(at)}.example.com:443`);
    const each = 'setup.refused_addresses holds at most 10 addresses, each once.';
    expect(refusalOf({ ...failed, refusedAddresses: many(maxRefusedAddresses) })).toBeUndefined();
    expect(refusalOf({ ...failed, refusedAddresses: many(maxRefusedAddresses + 1) })).toBe(each);
    expect(refusalOf({ ...failed, refusedAddresses: ['a.example:1', 'a.example:1'] })).toBe(each);
    const longest = `${'a'.repeat(253)}:65535`;
    expect(refusalOf({ ...failed, refusedAddresses: [longest] })).toBeUndefined();
    for (const address of ['', 'example.com', 'a b:443', '<b>:443', `a${longest}`]) {
      expect(refusalOf({ ...failed, refusedAddresses: [address] })).toBe(
        'setup.refused_addresses holds only hosts with their ports.',
      );
    }
  });
});
