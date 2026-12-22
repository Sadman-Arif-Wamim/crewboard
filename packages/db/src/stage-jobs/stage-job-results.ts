// A run's result as `stage_jobs.result` stores it: snake case, as the API speaks it. Read back,
// it goes through the domain's parser again, so a stored result always keeps the domain's rules.
// Parsed by hand, like every row this package reads: zod is only a dev dependency here, and the
// images install production dependencies alone.
import {
  parseStageJobResult,
  runFailureReasons,
  type PermissionTotals,
  type RawRunChange,
  type RawStageJobResult,
  type RunFailureReason,
  type StageJobResult,
  type TestRun,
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

/** The JSON a result is stored as. */
export function stageJobResultJson(result: StageJobResult): { [key: string]: JsonValue } {
  const { permissions } = result;
  const requests =
    permissions === undefined
      ? {}
      : { permissions: { allowed: permissions.allowed, refused: permissions.refused } };
  return result.outcome === 'succeeded'
    ? {
        outcome: result.outcome,
        change: changeJson(result.change),
        test: testJson(result.test),
        ...requests,
      }
    : {
        outcome: result.outcome,
        reason: result.reason,
        message: result.message,
        change: changeJson(result.change),
        test: testJson(result.test),
        ...requests,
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

function permissionsFrom(result: Json): { readonly permissions?: PermissionTotals } {
  if (result['permissions'] === undefined) {
    return {};
  }
  const { allowed, refused } = objectOf(result['permissions']);
  return { permissions: { allowed: numberOf(allowed), refused: numberOf(refused) } };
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
      ...permissionsFrom(result),
    };
  }
  if (result['outcome'] === 'failed' && isFailureReason(result['reason'])) {
    return {
      outcome: 'failed',
      reason: result['reason'],
      message: stringOf(result['message']),
      change: changeFrom(result['change']),
      test: result['test'] === null ? null : testFrom(result['test']),
      ...permissionsFrom(result),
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
