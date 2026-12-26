// What a job came to, as the run view and the brief page say it (ADR 0049): what it used of its
// limits, why it failed and how its tests ended. Messages, output and token counts are untrusted.
import type { Run, RunJob } from './api.ts';
import { visibleText } from './review.ts';
import { durationWords, isJobOpen, jobWords } from './run-view.ts';

type CompletedJob = Extract<RunJob, { status: 'completed' }>;

/** Why a job ended without its work, in the runner's words; undefined for any other. */
export function failureWords(job: RunJob): string | undefined {
  if (job.status === 'abandoned') {
    return `${jobWords(job, 0).holder}.`;
  }
  return job.status === 'completed' && job.failure !== null
    ? visibleText(job.failure.message)
    : undefined;
}

/** Why the run's last ended attempt gave nothing; undefined when it did, or none has ended. */
export function lastFailureWords(run: Run): string | undefined {
  const last = run.jobs.findLast((job) => !isJobOpen(job));
  const why = last === undefined ? undefined : failureWords(last);
  return last === undefined || why === undefined
    ? undefined
    : `Attempt ${String(last.attempt)} ended without a plan: ${why}`;
}

const bytesPerMib = 1024 * 1024;
const count = (value: number) => value.toLocaleString('en');

/** Bytes in MiB for people: one decimal below ten. */
function mibWords(bytes: number): string {
  const mib = bytes / bytesPerMib;
  return mib < 10 ? mib.toFixed(1) : String(Math.round(mib));
}

/** What the agent's turn used of each limit it had (ADR 0049), as the runner counted it. */
export interface UsageWords {
  readonly time: string;
  readonly steps: string;
  readonly output: string;
  /** The engine's own word: the runner cannot check it. */
  readonly tokens: string;
}

export function usageWords(job: RunJob): UsageWords {
  const limits = job.status === 'queued' ? null : job.limits;
  const usage = job.status === 'completed' ? job.usage : null;
  if (usage === null) {
    // Nothing is counted yet, or nothing was: say what it may use, if that is known.
    const upTo = (limit: string | undefined) =>
      limit !== undefined && isJobOpen(job)
        ? `Up to ${limit}, counted when the job ends`
        : isJobOpen(job)
          ? 'Counted when the job ends'
          : 'Not recorded';
    return {
      time: upTo(limits === null ? undefined : `${String(limits.time_minutes)} min`),
      steps: upTo(limits === null ? undefined : `${count(limits.steps)} steps`),
      output: upTo(limits === null ? undefined : `${String(limits.output_mib)} MiB`),
      tokens: isJobOpen(job) ? 'Counted when the job ends' : 'Not reported',
    };
  }
  const time = durationWords(usage.turn_ms);
  const output = mibWords(usage.output_bytes);
  return {
    time: limits === null ? time : `${time} of ${String(limits.time_minutes)} min`,
    steps:
      limits === null
        ? `${count(usage.steps)} steps`
        : `${count(usage.steps)} of ${count(limits.steps)} steps`,
    output: limits === null ? `${output} MiB` : `${output} of ${String(limits.output_mib)} MiB`,
    tokens: tokenWords(usage.tokens),
  };
}

type Tokens = NonNullable<CompletedJob['usage']>['tokens'];

function tokenWords(tokens: Tokens): string {
  if (tokens === null) {
    return 'Not reported';
  }
  const parts = (
    [
      ['in total', tokens.total],
      ['input', tokens.input],
      ['cached input', tokens.cached_input],
      ['cache writes', tokens.cached_write],
      ['output', tokens.output],
    ] as const
  ).flatMap(([name, value]) => (value === null ? [] : [`${count(value)} ${name}`]));
  return `${parts.join(', ')}. Reported by the engine.`;
}

export type SetupRun = NonNullable<CompletedJob['setup']>;

/** How the job's setup command went; undefined when it ran none, or has not ended. */
export function setupRun(job: RunJob): SetupRun | undefined {
  return job.status === 'completed' ? (job.setup ?? undefined) : undefined;
}

/** How the setup command ended. */
export function setupWords(setup: SetupRun): string {
  const took = durationWords(setup.duration_ms);
  switch (setup.status) {
    case 'passed':
      return `Ran in ${took}`;
    case 'timed_out':
      return `Stopped after ${took}, at the timeout`;
    case 'failed':
      return `Failed in ${took}${setup.exit_code === null ? '' : ` with exit code ${String(setup.exit_code)}`}`;
  }
}

/** One sentence for each address the setup command was refused; the addresses are untrusted. */
export function refusedAddressWords(setup: SetupRun): readonly string[] {
  return setup.refused_addresses.map(
    (address) => `Setup tried to reach ${visibleText(address)}, which this runner does not list.`,
  );
}

export type TestRun = NonNullable<CompletedJob['test']>;

/** How a run of the stage's tests ended. */
export function testWords(test: TestRun): string {
  const took = durationWords(test.duration_ms);
  switch (test.status) {
    case 'passed':
      return `Passed in ${took}`;
    case 'timed_out':
      return `Stopped after ${took}, at the timeout`;
    case 'failed':
      return `Failed in ${took}${test.exit_code === null ? '' : ` with exit code ${String(test.exit_code)}`}`;
  }
}

/** The job's test runs, first to last; two when they failed on work they had passed on before. */
export function testRuns(job: RunJob): readonly TestRun[] {
  return job.status === 'completed'
    ? [job.first_test, job.test].filter((test) => test !== null)
    : [];
}

/** What two test runs of the same commit say about the tests. */
export function rerunWords(runs: readonly TestRun[]): string | undefined {
  if (runs.length < 2) {
    return undefined;
  }
  return runs.at(-1)?.status === 'passed'
    ? 'The tests failed once, then passed on the same commit. The run changed nothing, so the tests may be unreliable.'
    : 'The tests had passed on this commit before. They failed, and failed again from clean files.';
}
