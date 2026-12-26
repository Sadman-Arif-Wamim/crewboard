import { describe, expect, it } from 'vitest';
import type { Run, RunJob } from './api.ts';
import {
  failureWords,
  lastFailureWords,
  rerunWords,
  testRuns,
  testWords,
  usageWords,
  type TestRun,
} from './run-outcome.ts';

const base = {
  id: 'job-1',
  stage: 'build',
  attempt: 1,
  queued_at: '2026-12-19T10:00:00.000Z',
  trace_url: null,
};
const leasedAt = '2026-12-19T10:00:05.000Z';
const noCounts = {
  ...{ limits: null, failure: null, usage: null, setup: null, test: null },
  first_test: null,
};
const completedJob = {
  status: 'completed',
  ...base,
  engine: 'sim',
  contract_version: 1,
  outcome: 'succeeded',
  permissions: null,
  ...noCounts,
  leased_at: leasedAt,
  completed_at: '2026-12-19T10:00:35.000Z',
  progress_pruned_at: null,
} as const satisfies RunJob;

describe('what a job used', () => {
  const limits = { time_minutes: 60, steps: 300, output_mib: 64 };
  const usage = { turn_ms: 723_000, steps: 124, output_bytes: 1_258_291, tokens: null };

  it('shows each part against its limit, and says when tokens were not reported', () => {
    expect(usageWords({ ...completedJob, limits, usage })).toEqual({
      time: '12 min 3 s of 60 min',
      steps: '124 of 300 steps',
      output: '1.2 of 64 MiB',
      tokens: 'Not reported',
    });
  });

  it('labels tokens as the engine’s word, and leaves out what it did not say', () => {
    const tokens = {
      total: 12_345,
      input: 12_000,
      cached_input: null,
      cached_write: 0,
      output: 345,
    };
    expect(usageWords({ ...completedJob, limits, usage: { ...usage, tokens } }).tokens).toBe(
      '12,345 in total, 12,000 input, 0 cache writes, 345 output. Reported by the engine.',
    );
  });

  it('says what an open job may use, and when an old one was not counted', () => {
    const queued: RunJob = { status: 'queued', ...base, waiting_for: null };
    expect(usageWords(queued).steps).toBe('Counted when the job ends');
    const running: RunJob = {
      ...{ status: 'leased', ...base, engine: 'sim', contract_version: 1, limits },
      runner: { id: 'runner-1', name: 'example-runner' },
      ...{ leased_at: leasedAt, lease_expires_at: leasedAt },
    };
    expect(usageWords(running).steps).toBe('Up to 300 steps, counted when the job ends');
    expect(usageWords(completedJob).time).toBe('Not recorded');
  });
});

describe('why a job ended', () => {
  const failed: RunJob = {
    ...completedJob,
    outcome: 'failed',
    failure: { reason: 'step_limit_reached', message: 'Limit reached: steps (300).' },
  };
  const run = (...jobs: RunJob[]): Run => ({
    ...{ id: 'run-1', project_id: 'project-1', subject: { kind: 'brief', brief_id: 'brief-1' } },
    jobs,
  });

  it('gives the runner’s message, with hidden characters shown', () => {
    expect(failureWords(failed)).toBe('Limit reached: steps (300).');
    const tricky = { reason: 'agent_failed', message: 'No\u202Ework' } as const;
    expect(failureWords({ ...failed, failure: tricky })).toBe('No⟨U+202E⟩work');
    expect(failureWords(completedJob)).toBeUndefined();
  });

  it('tells a brief why the last attempt ended, also while the next one waits', () => {
    const next: RunJob = { status: 'queued', ...base, attempt: 2, waiting_for: null };
    const why = 'Attempt 1 ended without a plan: Limit reached: steps (300).';
    expect(lastFailureWords(run(failed))).toBe(why);
    expect(lastFailureWords(run(failed, next))).toBe(why);
    expect(lastFailureWords(run(failed, { ...completedJob, attempt: 2 }))).toBeUndefined();
    expect(lastFailureWords(run(next))).toBeUndefined();
  });

  it('says when no runner ever started a job that was given up', () => {
    const givenUp: RunJob = {
      ...{ status: 'abandoned', ...base, engine: null, contract_version: null, limits: null },
      ...{ reason: 'superseded', leased_at: null, abandoned_at: leasedAt },
      progress_pruned_at: null,
    };
    expect(failureWords(givenUp)).toBe('No runner started it.');
  });
});

describe('the tests of a job', () => {
  const failedOnce: TestRun = {
    ...{ status: 'failed', exit_code: 1, duration_ms: 2_000, output_tail: 'not ok 1' },
  };
  const passed: TestRun = {
    ...{ status: 'passed', exit_code: null, duration_ms: 3_000, output_tail: 'ok 1' },
  };

  it('are both shown when they ran twice, with what that means', () => {
    const runs = testRuns({ ...completedJob, first_test: failedOnce, test: passed });
    expect(runs.map(testWords)).toEqual(['Failed in 2 s with exit code 1', 'Passed in 3 s']);
    expect(rerunWords(runs)).toMatch(/^The tests failed once, then passed on the same commit\./);
    expect(rerunWords([failedOnce, failedOnce])).toContain('failed again');
  });

  it('are shown as they are when they ran once, or not at all', () => {
    expect(rerunWords(testRuns({ ...completedJob, test: passed }))).toBeUndefined();
    expect(testRuns(completedJob)).toEqual([]);
  });
});
