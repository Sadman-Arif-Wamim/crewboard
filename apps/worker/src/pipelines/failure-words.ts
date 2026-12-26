// Why a stage failed, in words for the person who finds the ticket blocked. The run's page has the
// runner's own message; this says what happened without a code to look up.
import type { StageFailureReason } from '@crewboard/app';

/** Each completes "The build stage failed because …". */
const because: Record<StageFailureReason, string> = {
  empty_change: 'its agent finished without changing any file',
  tests_failed: 'its tests failed',
  tests_timed_out: 'its tests ran past their timeout',
  setup_failed: 'the project’s setup command failed on files the run had not changed',
  setup_failed_on_change: 'the project’s setup command failed on its change',
  engine_unavailable: 'the runner could not start the engine it needs',
  agent_failed: 'its agent could not do the work',
  agent_crashed: 'its agent’s program ended before the work was done',
  agent_silent: 'its agent stopped responding',
  agent_message_too_large: 'its agent sent a message larger than the runner accepts',
  agent_timed_out: 'its agent took too long to start',
  time_limit_reached: 'its agent reached a limit: time',
  step_limit_reached: 'its agent reached a limit: steps',
  output_limit_reached: 'its agent reached a limit: output',
  agent_stopped: 'its agent stopped before finishing',
  stage_not_runnable: 'the project’s pipeline file is not valid or has no such stage',
  repository_unavailable: 'the commit it starts from is not in the project’s repository',
  repository_too_large: 'the project’s repository is larger than the runner accepts',
  secret_in_change: 'its change held a key, so it was not kept',
  branch_too_large: 'its change is larger than crewboard accepts',
  invalid_job: 'the runner could not read the job',
  lease_expired: 'its runner stopped answering',
  superseded: 'another attempt replaced it',
  no_result: 'its runner gave no result',
};

function isReason(code: string): code is StageFailureReason {
  return Object.hasOwn(because, code);
}

/** Why the stage failed for good; `code` is the last attempt's reason, and `attempts` how many failed. */
export function stageFailureWords(stage: string, code: string, attempts: number): string {
  const why = isReason(code) ? because[code] : `its run ended with ${code}`;
  return attempts <= 1
    ? `The ${stage} stage failed because ${why}.`
    : `The ${stage} stage failed ${String(attempts)} times, the last time because ${why}.`;
}
