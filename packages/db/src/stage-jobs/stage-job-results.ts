// A run's result as `stage_jobs.result` stores it: snake case, as the API speaks it. Read back,
// it goes through the domain's parser again, so a stored result always keeps the domain's rules.
import {
  parseStageJobResult,
  runFailureReasons,
  type RawRunChange,
  type StageJobResult,
  type TestRun,
} from '@crewboard/domain';
import { z } from 'zod';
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
  return result.outcome === 'succeeded'
    ? { outcome: result.outcome, change: changeJson(result.change), test: testJson(result.test) }
    : {
        outcome: result.outcome,
        reason: result.reason,
        message: result.message,
        change: changeJson(result.change),
        test: testJson(result.test),
      };
}

const storedChange = z
  .object({
    commit: z.string(),
    diff: z.object({ files_changed: z.number(), insertions: z.number(), deletions: z.number() }),
  })
  .transform((change): RawRunChange => ({
    commit: change.commit,
    diff: {
      filesChanged: change.diff.files_changed,
      insertions: change.diff.insertions,
      deletions: change.diff.deletions,
    },
  }));

const notConfigured = z.object({ status: z.literal('not_configured') });

const passed = z
  .object({ status: z.literal('passed'), duration_ms: z.number(), output_tail: z.string() })
  .transform((test) => ({
    status: test.status,
    durationMs: test.duration_ms,
    outputTail: test.output_tail,
  }));

const timedOut = z
  .object({ status: z.literal('timed_out'), duration_ms: z.number(), output_tail: z.string() })
  .transform((test) => ({
    status: test.status,
    durationMs: test.duration_ms,
    outputTail: test.output_tail,
  }));

const failed = z
  .object({
    status: z.literal('failed'),
    exit_code: z.number().nullable(),
    duration_ms: z.number(),
    output_tail: z.string(),
  })
  .transform((test) => ({
    status: test.status,
    exitCode: test.exit_code,
    durationMs: test.duration_ms,
    outputTail: test.output_tail,
  }));

const storedResult = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('succeeded'),
    change: storedChange,
    test: z.union([notConfigured, passed]),
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.enum(runFailureReasons),
    message: z.string(),
    change: storedChange.nullable(),
    test: z.union([notConfigured, passed, timedOut, failed]).nullable(),
  }),
]);

/** A stored result, parsed again; throws if it no longer keeps the domain's rules. */
export function stageJobResultFrom(stored: unknown): StageJobResult {
  const shaped = storedResult.safeParse(stored);
  if (!shaped.success) {
    throw new Error('A stored stage job result does not parse.');
  }
  const parsed = parseStageJobResult(shaped.data);
  if (!parsed.ok) {
    throw new Error(`A stored stage job result breaks a rule: ${parsed.error.message}`);
  }
  return parsed.value;
}
