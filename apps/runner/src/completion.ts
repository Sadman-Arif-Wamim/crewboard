// What the runner reports when it completes a job (P1-26): the domain's result of the run, as
// the API's snake-case body.
import type {
  FailedTest,
  RunChange,
  SetupRun,
  StageJobResult,
  TestRun,
  TimedOutTest,
} from '@crewboard/domain';
import type { paths } from '@crewboard/sdk';

/** The request body of POST …/complete without its fencing token, as the SDK types it. */
type CompletionBody = DistributiveOmit<
  paths['/v1/orgs/{org_id}/stage-jobs/{job_id}/complete']['post']['requestBody']['content']['application/json'],
  'fencing_token'
>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function changeJson(change: RunChange | null) {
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

function ranTestJson(test: FailedTest | TimedOutTest) {
  const ran = { duration_ms: test.durationMs, output_tail: test.outputTail };
  return test.status === 'failed'
    ? { status: test.status, exit_code: test.exitCode, ...ran }
    : { status: test.status, ...ran };
}

function testJson(test: TestRun) {
  switch (test.status) {
    case 'not_configured':
      return { status: test.status };
    case 'failed':
    case 'timed_out':
      return ranTestJson(test);
    case 'passed':
      return { status: test.status, duration_ms: test.durationMs, output_tail: test.outputTail };
  }
}

function setupJson(setup: SetupRun) {
  const ran = { duration_ms: setup.durationMs };
  if (setup.status === 'passed') {
    return { status: setup.status, ...ran };
  }
  const ended = {
    ...ran,
    ...{ output_tail: setup.outputTail, refused_addresses: [...setup.refusedAddresses] },
  };
  return setup.status === 'failed'
    ? { status: setup.status, exit_code: setup.exitCode, ...ended }
    : { status: setup.status, ...ended };
}

function countsJson({ permissions, usage, firstTest, setup }: StageJobResult) {
  return {
    ...(setup === undefined ? {} : { setup: setupJson(setup) }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(usage === undefined
      ? {}
      : {
          usage: {
            ...{ turn_ms: usage.turnMs, steps: usage.steps, output_bytes: usage.outputBytes },
            tokens:
              usage.tokens === null
                ? null
                : {
                    ...{ total: usage.tokens.total, input: usage.tokens.input },
                    cached_input: usage.tokens.cachedInput,
                    cached_write: usage.tokens.cachedWrite,
                    output: usage.tokens.output,
                  },
          },
        }),
    ...(firstTest === undefined ? {} : { first_test: ranTestJson(firstTest) }),
  };
}

/** The completion body for a run's result, without the fencing token. */
export function completionBodyOf(result: StageJobResult): CompletionBody {
  const counted = countsJson(result);
  if (result.outcome === 'succeeded') {
    return {
      outcome: 'succeeded',
      change: changeJson(result.change),
      test:
        result.test.status === 'passed'
          ? {
              status: 'passed',
              duration_ms: result.test.durationMs,
              output_tail: result.test.outputTail,
            }
          : { status: 'not_configured' },
      ...counted,
    };
  }
  return {
    outcome: 'failed',
    reason: result.reason,
    message: result.message,
    change: changeJson(result.change),
    test: result.test === null ? null : testJson(result.test),
    ...counted,
  };
}
