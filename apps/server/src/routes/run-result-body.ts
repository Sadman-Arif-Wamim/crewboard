// The body of a runner's completion (P1-26): the outcome and what the run produced, in the API's
// snake case, turned into the domain's result, whose parser checks the rules a result keeps.
import {
  maxRunFailureMessageLength,
  maxTestOutputTailLength,
  runFailureReasons,
  type FailedTest,
  type RawRunChange,
  type RawStageJobResult,
  type TestRun,
  type TimedOutTest,
} from '@crewboard/domain';
import { z } from 'zod';
import { reportedUsageOf, reportedUsageSchema } from './run-usage-body.ts';
import { fencingTokenField } from '../http/fenced-write.ts';

const count = z.number().int().min(0);

const changeSchema = z
  .object({
    commit: z.string().describe('The commit the run pushed on its branch: PUT the branch first.'),
    diff: z.object({
      files_changed: count.min(1),
      insertions: count,
      deletions: count,
    }),
  })
  .describe('What the run committed, against the job’s base commit.');

const outputTail = z
  .string()
  .max(maxTestOutputTailLength)
  .describe(
    'The last part of the test command’s output, without control characters but \\n and \\t.',
  );

const notConfigured = z.object({ status: z.literal('not_configured') });
const passed = z.object({
  status: z.literal('passed'),
  duration_ms: count,
  output_tail: outputTail,
});
const timedOut = z.object({
  status: z.literal('timed_out'),
  duration_ms: count,
  output_tail: outputTail,
});
const failed = z.object({
  status: z.literal('failed'),
  exit_code: z.number().int().nullable().describe('Null when a signal ended the command.'),
  duration_ms: count,
  output_tail: outputTail,
});

const permissions = z
  .object({ allowed: count, refused: count })
  .optional()
  .describe(
    'How many of the agent’s requests the runner allowed and refused (ADR 0044): permission requests, and reads and writes of files. Left out when no agent ran.',
  );

const firstTest = z
  .discriminatedUnion('status', [timedOut, failed])
  .optional()
  .describe(
    'The first run of the tests, when they failed on work that they had passed on before and were run once more (ADR 0050). `test` is then the second run.',
  );

/** What a run counted, whatever its outcome. */
const counts = { permissions, usage: reportedUsageSchema.optional(), first_test: firstTest };

/** A completion's body: an outcome, and the result that goes with it. */
export const completionBody = z.discriminatedUnion('outcome', [
  z.object({
    fencing_token: fencingTokenField,
    outcome: z.literal('succeeded'),
    change: changeSchema.nullable(),
    test: z.discriminatedUnion('status', [notConfigured, passed]),
    ...counts,
  }),
  z.object({
    fencing_token: fencingTokenField,
    outcome: z.literal('failed'),
    reason: z.enum(runFailureReasons),
    message: z.string().min(1).max(maxRunFailureMessageLength).describe('Why the run failed.'),
    change: changeSchema.nullable(),
    test: z.discriminatedUnion('status', [notConfigured, passed, timedOut, failed]).nullable(),
    ...counts,
  }),
]);

export type CompletionBody = z.output<typeof completionBody>;

function rawChange(change: z.output<typeof changeSchema> | null): RawRunChange | null {
  return change === null
    ? null
    : {
        commit: change.commit,
        diff: {
          filesChanged: change.diff.files_changed,
          insertions: change.diff.insertions,
          deletions: change.diff.deletions,
        },
      };
}

type TestBody =
  | z.output<typeof notConfigured>
  | z.output<typeof passed>
  | z.output<typeof timedOut>
  | z.output<typeof failed>;

function rawTest(
  test: Exclude<TestBody, { status: 'passed' | 'not_configured' }>,
): FailedTest | TimedOutTest;
function rawTest(test: TestBody): TestRun;
function rawTest(test: TestBody): TestRun {
  switch (test.status) {
    case 'not_configured':
      return test;
    case 'failed':
      return {
        status: test.status,
        exitCode: test.exit_code,
        durationMs: test.duration_ms,
        outputTail: test.output_tail,
      };
    case 'passed':
    case 'timed_out':
      return { status: test.status, durationMs: test.duration_ms, outputTail: test.output_tail };
  }
}

function rawCounts({ permissions, usage, first_test }: CompletionBody) {
  return {
    ...(permissions === undefined ? {} : { permissions }),
    ...(usage === undefined ? {} : { usage: reportedUsageOf(usage) }),
    ...(first_test === undefined ? {} : { firstTest: rawTest(first_test) }),
  };
}

/** The domain's raw result for a completion's body, for `parseStageJobResult` to check. */
export function rawResultOf(body: CompletionBody): RawStageJobResult {
  const counted = rawCounts(body);
  if (body.outcome === 'succeeded') {
    const test = body.test;
    return {
      outcome: 'succeeded',
      change: rawChange(body.change),
      test:
        test.status === 'passed'
          ? { status: 'passed', durationMs: test.duration_ms, outputTail: test.output_tail }
          : test,
      ...counted,
    };
  }
  return {
    outcome: 'failed',
    reason: body.reason,
    message: body.message,
    change: rawChange(body.change),
    test: body.test === null ? null : rawTest(body.test),
    ...counted,
  };
}
