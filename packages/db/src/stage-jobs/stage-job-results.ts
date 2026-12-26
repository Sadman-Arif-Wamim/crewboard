// A run's result as `stage_jobs.result` stores it: snake case, as the API speaks it. Read back,
// it goes through the domain's parser again, so a stored result always keeps the domain's rules.
// Parsed by hand, like every row this package reads: zod is only a dev dependency here, and the
// images install production dependencies alone.
import {
  parseStageJobResult,
  runFailureReasons,
  tokenTotalsOf,
  type FailedTest,
  type PermissionTotals,
  type RawRunChange,
  type RawStageJobResult,
  type RunFailureReason,
  type SetupRun,
  type RunUsage,
  type StageJobResult,
  type TestRun,
  type TimedOutTest,
} from '@crewboard/domain';
import type { JsonValue } from '../events/json.ts';

function changeJson(change: StageJobResult['change']): JsonValue {
  return change === null
    ? null
    : {
        commit: change.commit,
        diff: {
          files_changed: change.diff.filesChanged,
          insertions: change.diff.insertions,
          deletions: change.diff.deletions,
        },
      };
}

function testJson(test: TestRun | null): JsonValue {
  if (test === null) {
    return null;
  }
  switch (test.status) {
    case 'not_configured':
      return { status: test.status };
    case 'failed':
      return {
        status: test.status,
        exit_code: test.exitCode,
        duration_ms: test.durationMs,
        output_tail: test.outputTail,
      };
    case 'passed':
    case 'timed_out':
      return { status: test.status, duration_ms: test.durationMs, output_tail: test.outputTail };
  }
}

function usageJson({ turnMs, steps, outputBytes, tokens }: RunUsage): JsonValue {
  return {
    ...{ turn_ms: turnMs, steps, output_bytes: outputBytes },
    tokens:
      tokens === null
        ? null
        : {
            total: tokens.total,
            input: tokens.input,
            cached_input: tokens.cachedInput,
            cached_write: tokens.cachedWrite,
            output: tokens.output,
          },
  };
}

function setupJson(setup: SetupRun): JsonValue {
  return setup.status === 'passed'
    ? { status: setup.status, duration_ms: setup.durationMs }
    : {
        status: setup.status,
        ...(setup.status === 'failed' ? { exit_code: setup.exitCode } : {}),
        duration_ms: setup.durationMs,
        output_tail: setup.outputTail,
        refused_addresses: [...setup.refusedAddresses],
      };
}

/** The JSON a result is stored as. */
export function stageJobResultJson(result: StageJobResult): { [key: string]: JsonValue } {
  const { permissions, usage, setup, firstTest } = result;
  const counts = {
    ...(permissions === undefined
      ? {}
      : { permissions: { allowed: permissions.allowed, refused: permissions.refused } }),
    ...(usage === undefined ? {} : { usage: usageJson(usage) }),
    ...(setup === undefined ? {} : { setup: setupJson(setup) }),
    ...(firstTest === undefined ? {} : { first_test: testJson(firstTest) }),
  };
  return result.outcome === 'succeeded'
    ? {
        outcome: result.outcome,
        change: changeJson(result.change),
        test: testJson(result.test),
        ...counts,
      }
    : {
        outcome: result.outcome,
        reason: result.reason,
        message: result.message,
        change: changeJson(result.change),
        test: testJson(result.test),
        ...counts,
      };
}

/** Thrown when stored JSON does not have a result's shape. */
class NotAResult extends Error {
  constructor() {
    super('A stored stage job result does not parse.');
  }
}

type Json = Readonly<Record<string, unknown>>;

function objectOf(value: unknown): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new NotAResult();
  }
  // Safe: a non-null object that is not an array; its fields are read as unknown.
  return value as Json;
}

function numberOf(value: unknown): number {
  if (typeof value !== 'number') {
    throw new NotAResult();
  }
  return value;
}

function stringOf(value: unknown): string {
  if (typeof value !== 'string') {
    throw new NotAResult();
  }
  return value;
}

function changeFrom(value: unknown): RawRunChange | null {
  if (value === null) {
    return null;
  }
  const change = objectOf(value);
  const diff = objectOf(change['diff']);
  return {
    commit: stringOf(change['commit']),
    diff: {
      filesChanged: numberOf(diff['files_changed']),
      insertions: numberOf(diff['insertions']),
      deletions: numberOf(diff['deletions']),
    },
  };
}

function testFrom(value: unknown): TestRun {
  const raw = objectOf(value);
  switch (raw['status']) {
    case 'not_configured':
      return { status: 'not_configured' };
    case 'passed':
    case 'timed_out':
      return {
        status: raw['status'],
        durationMs: numberOf(raw['duration_ms']),
        outputTail: stringOf(raw['output_tail']),
      };
    case 'failed':
      return {
        status: 'failed',
        exitCode: raw['exit_code'] === null ? null : numberOf(raw['exit_code']),
        durationMs: numberOf(raw['duration_ms']),
        outputTail: stringOf(raw['output_tail']),
      };
    default:
      throw new NotAResult();
  }
}

function permissionsFrom(value: unknown): PermissionTotals {
  const { allowed, refused } = objectOf(value);
  return { allowed: numberOf(allowed), refused: numberOf(refused) };
}

function usageFrom(value: unknown): RunUsage {
  const usage = objectOf(value);
  const tokens = usage['tokens'] === null ? null : objectOf(usage['tokens']);
  return {
    turnMs: numberOf(usage['turn_ms']),
    steps: numberOf(usage['steps']),
    outputBytes: numberOf(usage['output_bytes']),
    tokens:
      tokens === null
        ? null
        : tokenTotalsOf({
            total: tokens['total'],
            input: tokens['input'],
            cachedInput: tokens['cached_input'],
            cachedWrite: tokens['cached_write'],
            output: tokens['output'],
          }),
  };
}

function setupFrom(value: unknown): SetupRun {
  const setup = objectOf(value);
  const durationMs = numberOf(setup['duration_ms']);
  if (setup['status'] === 'passed') {
    return { status: 'passed', durationMs };
  }
  const addresses: unknown = setup['refused_addresses'];
  if (!Array.isArray(addresses)) {
    throw new NotAResult();
  }
  const ended = {
    durationMs,
    outputTail: stringOf(setup['output_tail']),
    refusedAddresses: addresses.map(stringOf),
  };
  switch (setup['status']) {
    case 'failed':
      return {
        status: 'failed',
        exitCode: setup['exit_code'] === null ? null : numberOf(setup['exit_code']),
        ...ended,
      };
    case 'timed_out':
      return { status: 'timed_out', ...ended };
    default:
      throw new NotAResult();
  }
}

function firstTestFrom(value: unknown): FailedTest | TimedOutTest {
  const test = testFrom(value);
  if (test.status !== 'failed' && test.status !== 'timed_out') {
    throw new NotAResult();
  }
  return test;
}

/** What a result counts beside its outcome; each was added later, so an older result lacks it. */
function countsFrom(
  result: Json,
): Pick<StageJobResult, 'permissions' | 'usage' | 'setup' | 'firstTest'> {
  const { permissions, usage, setup, first_test: firstTest } = result;
  return {
    ...(permissions === undefined ? {} : { permissions: permissionsFrom(permissions) }),
    ...(usage === undefined ? {} : { usage: usageFrom(usage) }),
    ...(setup === undefined ? {} : { setup: setupFrom(setup) }),
    ...(firstTest === undefined ? {} : { firstTest: firstTestFrom(firstTest) }),
  };
}

function isFailureReason(value: unknown): value is RunFailureReason {
  return runFailureReasons.some((reason) => reason === value);
}

function rawResultFrom(value: unknown): RawStageJobResult {
  const result = objectOf(value);
  if (result['outcome'] === 'succeeded') {
    const test = testFrom(result['test']);
    if (test.status !== 'passed' && test.status !== 'not_configured') {
      throw new NotAResult();
    }
    return {
      outcome: 'succeeded',
      change: changeFrom(result['change']),
      test,
      ...countsFrom(result),
    };
  }
  if (result['outcome'] === 'failed' && isFailureReason(result['reason'])) {
    return {
      outcome: 'failed',
      reason: result['reason'],
      message: stringOf(result['message']),
      change: changeFrom(result['change']),
      test: result['test'] === null ? null : testFrom(result['test']),
      ...countsFrom(result),
    };
  }
  throw new NotAResult();
}

/** A stored result, parsed again; throws if it no longer keeps the domain's rules. */
export function stageJobResultFrom(stored: unknown): StageJobResult {
  const parsed = parseStageJobResult(rawResultFrom(stored));
  if (!parsed.ok) {
    throw new Error(`A stored stage job result breaks a rule: ${parsed.error.message}`);
  }
  return parsed.value;
}
