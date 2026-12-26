import { describe, expect, it } from 'vitest';
import type { RunJob } from './api.ts';
import { refusedAddressWords, setupRun, setupWords, type SetupRun } from './run-outcome.ts';

const completedJob = {
  ...{ status: 'completed', id: 'job-1', stage: 'build', attempt: 1, engine: 'sim' },
  ...{ contract_version: 1, outcome: 'succeeded', permissions: null, trace_url: null },
  ...{ limits: null, failure: null, usage: null, setup: null, test: null, first_test: null },
  ...{ queued_at: '2026-12-19T10:00:00.000Z', leased_at: '2026-12-19T10:00:05.000Z' },
  ...{ completed_at: '2026-12-19T10:00:35.000Z', progress_pruned_at: null },
} as const satisfies RunJob;

describe('the setup of a job', () => {
  const setup: SetupRun = {
    ...{ status: 'failed', exit_code: 1, duration_ms: 2_000, output_tail: 'npm error 403' },
    refused_addresses: ['registry.example.com:443', 'files.example.com:443'],
  };

  it('is shown once the job has ended, if it ran', () => {
    expect(setupRun({ ...completedJob, setup })).toEqual(setup);
    expect(setupRun(completedJob)).toBeUndefined();
  });

  it('says how it ended, and each address it was refused', () => {
    expect(setupWords(setup)).toBe('Failed in 2 s with exit code 1');
    expect(setupWords({ ...setup, exit_code: null })).toBe('Failed in 2 s');
    expect(setupWords({ ...setup, status: 'timed_out' })).toBe('Stopped after 2 s, at the timeout');
    expect(setupWords({ ...setup, status: 'passed' })).toBe('Ran in 2 s');
    expect(refusedAddressWords(setup)).toEqual([
      'Setup tried to reach registry.example.com:443, which this runner does not list.',
      'Setup tried to reach files.example.com:443, which this runner does not list.',
    ]);
  });
});
