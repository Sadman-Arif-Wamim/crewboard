import { describe, expect, it } from 'vitest';
import { RunId, TicketId } from '@crewboard/kernel';
import {
  maxRunFailureMessageLength,
  maxTestOutputTailLength,
  parseStageJobResult,
  runBranchName,
  type RawRunChange,
  type RawStageJobResult,
} from './run-result.ts';
import type { FailedSetup } from './run-setup.ts';

const commit = 'c0ffee'.padEnd(40, '0');
const change: RawRunChange = { commit, diff: { filesChanged: 1, insertions: 3, deletions: 0 } };
const passed = { status: 'passed', durationMs: 120, outputTail: 'ok 1 - greets\n' } as const;
const failedTest = { status: 'failed', exitCode: 1, durationMs: 80, outputTail: 'not ok' } as const;

function failed(overrides: Partial<Extract<RawStageJobResult, { outcome: 'failed' }>>) {
  return parseStageJobResult({
    outcome: 'failed',
    reason: 'tests_failed',
    message: 'The stage’s test command failed.',
    change,
    test: failedTest,
    ...overrides,
  });
}

describe('parseStageJobResult', () => {
  it('accepts a run that changed something and passed its test, or has none', () => {
    expect(parseStageJobResult({ outcome: 'succeeded', change, test: passed })).toEqual({
      ok: true,
      value: { outcome: 'succeeded', change, test: passed },
    });
    expect(
      parseStageJobResult({ outcome: 'succeeded', change, test: { status: 'not_configured' } }).ok,
    ).toBe(true);
  });

  it('accepts a run that checked the work and changed nothing, whatever its test said', () => {
    expect(parseStageJobResult({ outcome: 'succeeded', change: null, test: passed })).toEqual({
      ok: true,
      value: { outcome: 'succeeded', change: null, test: passed },
    });
    expect(failed({ change: null })).toMatchObject({ ok: true, value: { change: null } });
  });

  it('refuses a commit that is not a commit ID, and a change of no file', () => {
    expect(
      parseStageJobResult({
        outcome: 'succeeded',
        change: { ...change, commit: 'main' },
        test: passed,
      }),
    ).toMatchObject({ ok: false, error: { code: 'InvalidRunResult' } });
    expect(
      parseStageJobResult({
        outcome: 'succeeded',
        change: { commit, diff: { filesChanged: 0, insertions: 0, deletions: 0 } },
        test: passed,
      }).ok,
    ).toBe(false);
    expect(
      parseStageJobResult({
        outcome: 'succeeded',
        change: { commit, diff: { filesChanged: 1, insertions: -1, deletions: 0 } },
        test: passed,
      }).ok,
    ).toBe(false);
  });

  it('keeps a failed test with its change and output', () => {
    expect(failed({})).toMatchObject({
      ok: true,
      value: { outcome: 'failed', reason: 'tests_failed', change, test: failedTest },
    });
    expect(failed({ test: { ...failedTest, exitCode: null } }).ok).toBe(true);
  });

  it('refuses a test failure without a failed test', () => {
    expect(failed({ test: passed }).ok).toBe(false);
    expect(failed({ reason: 'tests_timed_out' }).ok).toBe(false);
    expect(
      failed({
        reason: 'tests_timed_out',
        test: { status: 'timed_out', durationMs: 600_000, outputTail: '' },
      }).ok,
    ).toBe(true);
  });

  it('refuses an empty change that has a change', () => {
    expect(failed({ reason: 'empty_change', test: null }).ok).toBe(false);
    expect(failed({ reason: 'empty_change', change: null, test: null }).ok).toBe(true);
  });

  it('bounds the message and the output, and refuses control characters in them', () => {
    expect(failed({ message: '' }).ok).toBe(false);
    expect(failed({ message: 'x'.repeat(maxRunFailureMessageLength + 1) }).ok).toBe(false);
    expect(failed({ message: 'line one\nline two\tend' }).ok).toBe(true);
    expect(failed({ message: 'escape \u001b[31m' }).ok).toBe(false);
    expect(
      failed({ test: { ...failedTest, outputTail: 'x'.repeat(maxTestOutputTailLength + 1) } }).ok,
    ).toBe(false);
    expect(failed({ test: { ...failedTest, outputTail: 'bell \u0007' } }).ok).toBe(false);
    expect(failed({ test: { ...failedTest, durationMs: 1.5 } }).ok).toBe(false);
  });

  it('keeps how many requests were allowed and refused, and refuses counts that are none', () => {
    const permissions = { allowed: 3, refused: 2 };
    expect(failed({ permissions })).toMatchObject({ ok: true, value: { permissions } });
    expect(
      parseStageJobResult({ outcome: 'succeeded', change, test: passed, permissions }),
    ).toMatchObject({ ok: true, value: { permissions } });
    expect(failed({ permissions: { allowed: -1, refused: 0 } })).toMatchObject({
      error: { message: 'permissions counts must be whole numbers, 0 or more.' },
    });
    expect(failed({ permissions: { allowed: 0, refused: 0.5 } }).ok).toBe(false);
    const without = failed({});
    expect(without.ok && 'permissions' in without.value).toBe(false);
  });

  it('keeps what a run used, and ignores token counts it cannot believe', () => {
    const tokens = { total: null, input: 5, cachedInput: null, cachedWrite: null, output: null };
    const usage = { turnMs: 1_200, steps: 3, outputBytes: 4_096, tokens };
    expect(failed({ usage: { ...usage, tokens: { ...tokens, output: -7 } } })).toMatchObject({
      value: { usage },
    });
    expect(failed({ usage: { ...usage, tokens: { ...tokens, input: 0.5 } } })).toMatchObject({
      value: { usage: { tokens: null } },
    });
    expect(failed({ usage: { ...usage, tokens: null, steps: -1 } })).toMatchObject({
      error: { message: 'usage counts must be whole numbers, 0 or more.' },
    });
  });

  it('keeps the first of two test runs, only of work the run did not change', () => {
    const checked = { outcome: 'succeeded', change: null, test: passed } as const;
    expect(parseStageJobResult({ ...checked, firstTest: failedTest })).toMatchObject({
      value: { test: passed, firstTest: failedTest },
    });
    expect(failed({ change: null, firstTest: failedTest }).ok).toBe(true);
    for (const refused of [
      parseStageJobResult({ ...checked, change, firstTest: failedTest }),
      parseStageJobResult({
        ...checked,
        test: { status: 'not_configured' },
        firstTest: failedTest,
      }),
      failed({ reason: 'agent_failed', change: null, test: null, firstTest: failedTest }),
    ]) {
      expect(refused).toMatchObject({ ok: false, error: { code: 'InvalidRunResult' } });
    }
    expect(
      parseStageJobResult({ ...checked, firstTest: { ...failedTest, durationMs: -1 } }),
    ).toMatchObject({
      error: { message: 'first_test.duration_ms must be a whole number, 0 or more.' },
    });
  });

  it('keeps how the setup went', () => {
    const setup = { status: 'passed', durationMs: 4_000 } as const;
    expect(
      parseStageJobResult({ outcome: 'succeeded', change, test: passed, setup }),
    ).toMatchObject({ ok: true, value: { setup } });
    expect(failed({ setup })).toMatchObject({ ok: true, value: { setup } });
    expect(failed({ setup: { ...setup, durationMs: -1 } })).toMatchObject({
      error: { message: 'setup.duration_ms must be a whole number, 0 or more.' },
    });
  });

  it('lets a setup that failed end a run, on its own change or before it had one', () => {
    const setup: FailedSetup = {
      ...{ status: 'failed', exitCode: 1, durationMs: 900, outputTail: 'npm error\n' },
      refusedAddresses: ['registry.example.com:443'],
    };
    const before = { reason: 'setup_failed', change: null, test: null, setup } as const;
    const after = { reason: 'setup_failed_on_change', change, test: null, setup } as const;
    expect(failed(before)).toMatchObject({ ok: true, value: before });
    expect(failed(after)).toMatchObject({ ok: true, value: after });

    const other = 'A setup that failed goes with a setup failure, and no other setup does.';
    expect(failed({ setup })).toMatchObject({ error: { message: other } });
    expect(
      parseStageJobResult({ outcome: 'succeeded', change, test: passed, setup }),
    ).toMatchObject({ error: { message: other } });
    expect(failed({ ...before, setup: { status: 'passed', durationMs: 1 } })).toMatchObject({
      error: { message: other },
    });
    expect(failed({ reason: 'setup_failed', change: null, test: null })).toMatchObject({
      error: { message: other },
    });
    expect(failed({ ...before, test: passed })).toMatchObject({
      error: { message: 'No test runs after a setup that failed.' },
    });
    const whose = 'A setup_failed_on_change failure has a change, and a setup_failed one has none.';
    expect(failed({ ...before, change })).toMatchObject({ error: { message: whose } });
    expect(failed({ ...after, change: null })).toMatchObject({ error: { message: whose } });
  });

  it('accepts a failure before any change or test', () => {
    expect(failed({ reason: 'agent_timed_out', change: null, test: null }).ok).toBe(true);
  });

  it('accepts a message and an output at exactly their limits', () => {
    expect(failed({ message: 'x'.repeat(maxRunFailureMessageLength) }).ok).toBe(true);
    expect(
      failed({ test: { ...failedTest, outputTail: 'x'.repeat(maxTestOutputTailLength) } }).ok,
    ).toBe(true);
  });

  it('refuses C1 control characters but keeps the characters around them', () => {
    expect(failed({ message: 'delete \u007f' }).ok).toBe(false);
    expect(failed({ message: 'csi \u009b' }).ok).toBe(false);
    expect(failed({ message: 'tilde ~ and no-break \u00a0' }).ok).toBe(true);
    expect(failed({ message: 'unit separator \u001f' }).ok).toBe(false);
    expect(failed({ message: 'space \u0020' }).ok).toBe(true);
  });

  it('says what is wrong with each refused result', () => {
    const succeeded = (overrides: Partial<Extract<RawStageJobResult, { outcome: 'succeeded' }>>) =>
      parseStageJobResult({ outcome: 'succeeded', change, test: passed, ...overrides });
    const cases: readonly [ReturnType<typeof parseStageJobResult>, string][] = [
      [succeeded({ change: { ...change, commit: 'main' } }), 'change.commit: '],
      [
        succeeded({ change: { commit, diff: { filesChanged: 1, insertions: 0.5, deletions: 0 } } }),
        'change.diff counts must be whole numbers, 0 or more.',
      ],
      [
        succeeded({ change: { commit, diff: { filesChanged: 0, insertions: 0, deletions: 0 } } }),
        'change.diff.files_changed must be at least 1: a commit changes a file.',
      ],
      [
        succeeded({ test: { ...passed, durationMs: -1 } }),
        'test.duration_ms must be a whole number, 0 or more.',
      ],
      [
        succeeded({ test: { ...passed, outputTail: 'x'.repeat(maxTestOutputTailLength + 1) } }),
        `test.output_tail must be at most ${String(maxTestOutputTailLength)} characters.`,
      ],
      [
        succeeded({ test: { ...passed, outputTail: '\u0000' } }),
        'test.output_tail must not hold control characters other than \\n and \\t.',
      ],
      [
        failed({ test: { ...failedTest, exitCode: 1.5 } }),
        'test.exit_code must be a whole number or null.',
      ],
      [
        failed({ message: '' }),
        `message must be 1 to ${String(maxRunFailureMessageLength)} characters.`,
      ],
      [
        failed({ message: '\u0007' }),
        'message must not hold control characters other than \\n and \\t.',
      ],
      [failed({ reason: 'empty_change', test: null }), 'An empty_change failure has no change.'],
      [failed({ test: null }), 'A tests_failed failure has a failed test.'],
      [failed({ change: { ...change, commit: 'x' } }), 'change.commit: '],
      [failed({ test: { ...failedTest, durationMs: -1 } }), 'test.duration_ms'],
    ];
    for (const [result, message] of cases) {
      expect(result).toMatchObject({ ok: false, error: { code: 'InvalidRunResult' } });
      expect(result.ok ? '' : result.error.message.startsWith(message)).toBe(true);
    }
  });

  it('keeps a failed result’s fields as given', () => {
    expect(failed({ reason: 'agent_failed', change, test: passed })).toEqual({
      ok: true,
      value: {
        outcome: 'failed',
        reason: 'agent_failed',
        message: 'The stage’s test command failed.',
        change,
        test: passed,
      },
    });
  });
});

describe('runBranchName', () => {
  it('names the branch after the ticket and the run', () => {
    const ticketId = TicketId.parse('01936d8a-0000-7000-8000-000000000012');
    const runId = RunId.parse('01936d8a-0000-7000-8000-000000000013');
    if (!ticketId.ok || !runId.ok) {
      throw new Error('Expected valid IDs.');
    }
    expect(runBranchName(ticketId.value, runId.value)).toBe(
      'crewboard/01936d8a-0000-7000-8000-000000000012/01936d8a-0000-7000-8000-000000000013',
    );
  });
});
