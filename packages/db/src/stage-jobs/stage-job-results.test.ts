import { parseCommitId, type StageJobResult } from '@crewboard/domain';
import { describe, expect, it } from 'vitest';
import { stageJobResultFrom, stageJobResultJson } from './stage-job-results.ts';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const commit = parsed(parseCommitId('ba5e'.padEnd(40, '1')));
const change = { commit, diff: { filesChanged: 2, insertions: 7, deletions: 1 } };

const results: readonly StageJobResult[] = [
  { outcome: 'succeeded', change, test: { status: 'passed', durationMs: 340, outputTail: 'ok\n' } },
  { outcome: 'succeeded', change, test: { status: 'not_configured' } },
  { outcome: 'succeeded', change: null, test: { status: 'not_configured' } },
  {
    outcome: 'failed',
    reason: 'tests_failed',
    message: 'The stage’s test command failed.',
    change,
    test: { status: 'failed', exitCode: null, durationMs: 80, outputTail: 'not ok\n' },
  },
  {
    outcome: 'failed',
    reason: 'tests_timed_out',
    message: 'The stage’s test command ran too long.',
    change,
    test: { status: 'timed_out', durationMs: 600_000, outputTail: '' },
  },
  {
    outcome: 'failed',
    reason: 'empty_change',
    message: 'The agent changed no file.',
    change: null,
    test: null,
    usage: { turnMs: 1_500, steps: 7, outputBytes: 2_048, tokens: null },
  },
  {
    outcome: 'succeeded',
    change: null,
    test: { status: 'passed', durationMs: 90, outputTail: 'ok\n' },
    firstTest: { status: 'failed', exitCode: 1, durationMs: 80, outputTail: 'not ok\n' },
    usage: {
      ...{ turnMs: 1_500, steps: 7, outputBytes: 2_048 },
      tokens: { total: 12, input: 10, cachedInput: null, cachedWrite: 0, output: 2 },
    },
  },
  {
    outcome: 'succeeded',
    change: null,
    test: { status: 'not_configured' },
    setup: { status: 'passed', durationMs: 4_000 },
  },
  {
    outcome: 'failed',
    reason: 'setup_failed',
    message: 'The setup command failed.',
    change: null,
    test: null,
    setup: {
      ...{ status: 'failed', exitCode: null, durationMs: 900, outputTail: 'npm error\n' },
      refusedAddresses: ['registry.example.com:443'],
    },
  },
  {
    outcome: 'failed',
    reason: 'setup_failed_on_change',
    message: 'The setup command ran too long.',
    change: { commit, diff: { filesChanged: 2, insertions: 7, deletions: 1 } },
    test: null,
    setup: { status: 'timed_out', durationMs: 600_000, outputTail: '', refusedAddresses: [] },
  },
];

describe('stored stage job results', () => {
  it.each(results)('read back exactly as written: $outcome', (result) => {
    const stored: unknown = JSON.parse(JSON.stringify(stageJobResultJson(result)));
    expect(stageJobResultFrom(stored)).toEqual(result);
  });

  it('are stored in snake case, as the API speaks', () => {
    const [, , , failedTest] = results;
    if (failedTest === undefined) {
      throw new Error('Expected the failed test result.');
    }
    expect(stageJobResultJson(failedTest)).toEqual({
      outcome: 'failed',
      reason: 'tests_failed',
      message: 'The stage’s test command failed.',
      change: { commit, diff: { files_changed: 2, insertions: 7, deletions: 1 } },
      test: { status: 'failed', exit_code: null, duration_ms: 80, output_tail: 'not ok\n' },
    });
  });

  it('refuse a stored result that breaks the domain’s rules', () => {
    expect(() =>
      stageJobResultFrom({
        outcome: 'succeeded',
        change: 'none',
        test: { status: 'not_configured' },
      }),
    ).toThrow('does not parse');
    expect(() =>
      stageJobResultFrom({
        outcome: 'failed',
        reason: 'empty_change',
        message: 'The agent changed no file.',
        change: { commit, diff: { files_changed: 1, insertions: 1, deletions: 0 } },
        test: null,
      }),
    ).toThrow('breaks a rule');
  });
});
