// What a runner reports when it finishes a stage job (P1-26): the commit it pushed, what changed,
// and how the stage's test command went; or, for a failed run, why it failed. A run never passes
// with a failed test. Only a stage that checks work may pass without a change: the pipeline knows
// which stage that is, so it refuses a build that passed with none.
import { err, ok, type Result, type RunId, type TicketId } from '@crewboard/kernel';
import { parseCommitId, type CommitId } from '../project/repository.ts';
import { hasControlCharacters, isCount, type InvalidRunResult } from './result-checks.ts';
import { checkSetup, type SetupRun } from './run-setup.ts';
import { tokenTotalsOf, type RunUsage } from './run-usage.ts';

/**
 * The branch a run's work is pushed to, `crewboard/<ticket>/<run>` (ADR 0028), built only from
 * parsed IDs so nothing a ticket says reaches a ref name.
 */
export function runBranchName(ticketId: TicketId, runId: RunId): string {
  return `crewboard/${ticketId}/${runId}`;
}

/** Why a run failed. Stable codes: the board and the pipeline act on them. */
export const runFailureReasons = [
  /** The agent finished without changing a file. */
  'empty_change',
  /** The stage's test command exited with a failure. */
  'tests_failed',
  /** The stage's test command ran past its timeout and was stopped. */
  'tests_timed_out',
  /** The setup command failed on files the run had not changed (ADR 0054). */
  'setup_failed',
  /** The setup command failed on the run's own change. */
  'setup_failed_on_change',
  /** The runner could not start the engine it claimed the job with (ADR 0043). */
  'engine_unavailable',
  /** The agent broke the protocol, answered an error, or did not produce what its role must. */
  'agent_failed',
  /** The agent's program ended before its turn did. */
  'agent_crashed',
  /** The agent sent nothing for longer than the runner waits, and was stopped (ADR 0044). */
  'agent_silent',
  /** The agent sent a message larger than the runner accepts. */
  'agent_message_too_large',
  /** The agent ran past a timeout and was stopped. */
  'agent_timed_out',
  /** The agent's turn reached one of its role's limits, and was stopped (ADR 0049). */
  'time_limit_reached',
  'step_limit_reached',
  'output_limit_reached',
  /** The agent ended its turn without finishing, such as by refusing. */
  'agent_stopped',
  /** The pipeline has no agent stage of the job's name. */
  'stage_not_runnable',
  /** The job's base commit is not where the job says it is: on main, or on a run's branch. */
  'repository_unavailable',
  /** The job's repository is larger than the runner accepts. */
  'repository_too_large',
  /** The change holds a key its engine was given, so the runner did not push it (ADR 0046). */
  'secret_in_change',
  /** The run's branch is larger than the server accepts, or than the runner can search for keys. */
  'branch_too_large',
  /** The job the server sent does not parse. */
  'invalid_job',
] as const;
export type RunFailureReason = (typeof runFailureReasons)[number];

export const maxRunFailureMessageLength = 1_000;
/** The most of a test command's output a result keeps: its last part. */
export const maxTestOutputTailLength = 16 * 1024;

/** What a run's commit changed, against the job's base commit. */
export interface DiffStats {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}

/** The commit a run pushed on its branch, and what it changed. */
export interface RunChange {
  readonly commit: CommitId;
  readonly diff: DiffStats;
}

export interface PassedTest {
  readonly status: 'passed';
  readonly durationMs: number;
  readonly outputTail: string;
}

export interface FailedTest {
  readonly status: 'failed';
  /** Null when the command was ended by a signal rather than exiting. */
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputTail: string;
}

export interface TimedOutTest {
  readonly status: 'timed_out';
  readonly durationMs: number;
  readonly outputTail: string;
}

/** The stage has no test command. */
export interface NotConfiguredTest {
  readonly status: 'not_configured';
}

export type TestRun = PassedTest | FailedTest | TimedOutTest | NotConfiguredTest;

/**
 * How many of the agent's requests the runner allowed and refused: permission requests, and reads
 * and writes of files. Progress holds only so many entries, so an agent could fill it and hide a
 * later refusal there, but not here.
 */
export interface PermissionTotals {
  readonly allowed: number;
  readonly refused: number;
}

interface RunCounts {
  /** Left out when no agent ran, or by a runner from before requests were counted. */
  readonly permissions?: PermissionTotals;
  /** What the run used (ADR 0049). Left out when no turn began, or by an older runner. */
  readonly usage?: RunUsage;
  /** The last setup the run made (ADR 0054). Left out when it made none, or by an older runner. */
  readonly setup?: SetupRun;
  /**
   * The first run of the tests, when they failed on work that they had passed on before and were run
   * once more (ADR 0050); `test` is then the second run.
   */
  readonly firstTest?: FailedTest | TimedOutTest;
}

/** A run that passed: its test passed, or the stage has none. */
export interface SucceededRun extends RunCounts {
  readonly outcome: 'succeeded';
  /** Null when the run checked the work and found nothing to change. */
  readonly change: RunChange | null;
  readonly test: PassedTest | NotConfiguredTest;
}

/** A run that failed, with what it got done before it did. */
export interface FailedRun extends RunCounts {
  readonly outcome: 'failed';
  readonly reason: RunFailureReason;
  /** Says what went wrong, for people; never parsed. */
  readonly message: string;
  /** Null when the run pushed no commit. */
  readonly change: RunChange | null;
  /** Null when the test command never ran. */
  readonly test: TestRun | null;
}

export type StageJobResult = SucceededRun | FailedRun;

/** A run result as it arrives, before its commit ID and texts are checked. */
export type RawStageJobResult = RunCounts &
  (
    | {
        readonly outcome: 'succeeded';
        readonly change: RawRunChange | null;
        readonly test: PassedTest | NotConfiguredTest;
      }
    | {
        readonly outcome: 'failed';
        readonly reason: RunFailureReason;
        readonly message: string;
        readonly change: RawRunChange | null;
        readonly test: TestRun | null;
      }
  );

export interface RawRunChange {
  readonly commit: string;
  readonly diff: DiffStats;
}

function invalid(message: string): Result<never, InvalidRunResult> {
  return err({ code: 'InvalidRunResult', message });
}

function checkChange(raw: RawRunChange | null): Result<RunChange | null, InvalidRunResult> {
  if (raw === null) {
    return ok(null);
  }
  const commit = parseCommitId(raw.commit);
  if (!commit.ok) {
    return invalid(`change.commit: ${commit.error.message}`);
  }
  const { filesChanged, insertions, deletions } = raw.diff;
  if (![filesChanged, insertions, deletions].every(isCount)) {
    return invalid('change.diff counts must be whole numbers, 0 or more.');
  }
  if (filesChanged === 0) {
    return invalid('change.diff.files_changed must be at least 1: a commit changes a file.');
  }
  return ok({ commit: commit.value, diff: { filesChanged, insertions, deletions } });
}

function checkTest(test: TestRun): Result<TestRun, InvalidRunResult> {
  if (test.status === 'not_configured') {
    return ok(test);
  }
  if (!isCount(test.durationMs)) {
    return invalid('test.duration_ms must be a whole number, 0 or more.');
  }
  if (test.outputTail.length > maxTestOutputTailLength) {
    return invalid(
      `test.output_tail must be at most ${String(maxTestOutputTailLength)} characters.`,
    );
  }
  if (hasControlCharacters(test.outputTail)) {
    return invalid('test.output_tail must not hold control characters other than \\n and \\t.');
  }
  if (test.status === 'failed' && test.exitCode !== null && !Number.isSafeInteger(test.exitCode)) {
    return invalid('test.exit_code must be a whole number or null.');
  }
  return ok(test);
}

/** The test outcome each failure reason requires, if it requires one. */
const requiredTest: Partial<Record<RunFailureReason, TestRun['status']>> = {
  tests_failed: 'failed',
  tests_timed_out: 'timed_out',
};

/** A setup that failed ends its run, for a reason that says on whose files it failed. */
function checkSetupOutcome(raw: RawStageJobResult): Result<undefined, InvalidRunResult> {
  const reason = raw.outcome === 'failed' ? raw.reason : undefined;
  const isSetupReason = reason === 'setup_failed' || reason === 'setup_failed_on_change';
  const hasFailed = raw.setup !== undefined && raw.setup.status !== 'passed';
  if (isSetupReason !== hasFailed) {
    return invalid('A setup that failed goes with a setup failure, and no other setup does.');
  }
  if (isSetupReason && raw.test !== null) {
    return invalid('No test runs after a setup that failed.');
  }
  if (isSetupReason && (reason === 'setup_failed_on_change') !== (raw.change !== null)) {
    return invalid(
      'A setup_failed_on_change failure has a change, and a setup_failed one has none.',
    );
  }
  return ok(undefined);
}

/** The run's counts as they are stored: what an engine says of its tokens is checked, not refused. */
function checkCounts(raw: RawStageJobResult): Result<RunCounts, InvalidRunResult> {
  const { permissions, usage, setup, firstTest } = raw;
  if (permissions !== undefined && ![permissions.allowed, permissions.refused].every(isCount)) {
    return invalid('permissions counts must be whole numbers, 0 or more.');
  }
  if (usage !== undefined && ![usage.turnMs, usage.steps, usage.outputBytes].every(isCount)) {
    return invalid('usage counts must be whole numbers, 0 or more.');
  }
  if (setup !== undefined) {
    const checked = checkSetup(setup);
    if (!checked.ok) {
      return checked;
    }
  }
  const outcome = checkSetupOutcome(raw);
  if (!outcome.ok) {
    return outcome;
  }
  if (firstTest !== undefined) {
    const checked = checkTest(firstTest);
    if (!checked.ok) {
      return invalid(checked.error.message.replace('test.', 'first_test.'));
    }
    if (raw.change !== null || raw.test === null || raw.test.status === 'not_configured') {
      return invalid('first_test needs a second run of the tests, on work the run did not change.');
    }
  }
  return ok({
    ...(permissions === undefined ? {} : { permissions }),
    ...(usage === undefined
      ? {}
      : {
          usage: { ...usage, tokens: usage.tokens === null ? null : tokenTotalsOf(usage.tokens) },
        }),
    ...(setup === undefined ? {} : { setup }),
    ...(firstTest === undefined ? {} : { firstTest }),
  });
}

/** Checks a run's result against the rules a result must keep. */
export function parseStageJobResult(
  raw: RawStageJobResult,
): Result<StageJobResult, InvalidRunResult> {
  const counts = checkCounts(raw);
  if (!counts.ok) {
    return counts;
  }
  if (raw.outcome === 'succeeded') {
    const change = checkChange(raw.change);
    if (!change.ok) {
      return change;
    }
    const test = checkTest(raw.test);
    if (!test.ok) {
      return test;
    }
    return ok({ outcome: 'succeeded', change: change.value, test: raw.test, ...counts.value });
  }
  if (raw.message.length === 0 || raw.message.length > maxRunFailureMessageLength) {
    return invalid(`message must be 1 to ${String(maxRunFailureMessageLength)} characters.`);
  }
  if (hasControlCharacters(raw.message)) {
    return invalid('message must not hold control characters other than \\n and \\t.');
  }
  const change = checkChange(raw.change);
  if (!change.ok) {
    return change;
  }
  const test = raw.test === null ? ok(null) : checkTest(raw.test);
  if (!test.ok) {
    return test;
  }
  if (raw.reason === 'empty_change' && change.value !== null) {
    return invalid('An empty_change failure has no change.');
  }
  const needed = requiredTest[raw.reason];
  if (needed !== undefined && test.value?.status !== needed) {
    return invalid(`A ${raw.reason} failure has a ${needed} test.`);
  }
  return ok({
    outcome: 'failed',
    reason: raw.reason,
    message: raw.message,
    change: change.value,
    test: test.value,
    ...counts.value,
  });
}
