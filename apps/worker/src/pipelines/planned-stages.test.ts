import {
  attemptTimeoutMs,
  defaultRoleLimits,
  maxBesideTurnMs,
  takeBackAtEpochMs,
  turnLimitMinutes,
} from '@crewboard/domain';
import { defaultPipeline } from '@crewboard/pipeline-spec';
import { describe, expect, it } from 'vitest';
import { plannedStages } from './planned-stages.ts';

const minuteMs = 60_000;
/** The longest an operator may let a runner's tests run (CREWBOARD_RUNNER_TEST_TIMEOUT_MS). */
const longestTestsMs = 24 * 60 * minuteMs;
/** The longest an operator may let a project's setup run (CREWBOARD_RUNNER_SETUP_TIMEOUT_MS). */
const longestSetupMs = 60 * minuteMs;

describe('the clocks around a run of the default pipeline', () => {
  const agentStages = plannedStages(defaultPipeline).flatMap((stage) =>
    stage.role === 'build' || stage.role === 'qa' ? [stage] : [],
  );

  it.each([
    { tests: 'the default ten minutes', testTimeoutMs: 10 * minuteMs },
    { tests: 'the longest an operator may allow', testTimeoutMs: longestTestsMs },
  ])('end in order, with tests of $tests', ({ testTimeoutMs }) => {
    expect(agentStages.map((stage) => stage.name)).toEqual(['build', 'qa']);
    for (const stage of agentStages) {
      const limits = defaultRoleLimits[stage.role === 'qa' ? 'qa' : 'builder'];
      const turnMs = turnLimitMinutes(limits, stage.timeoutMs / minuteMs) * minuteMs;
      // Starting the agent twice over, git's work, two runs of the tests, and three setups.
      const besideTurnMs =
        2 * 10 * minuteMs + 310 * minuteMs + 2 * testTimeoutMs + 3 * longestSetupMs;
      const runMs = turnMs + besideTurnMs;
      const takenBackMs = takeBackAtEpochMs(0, limits, besideTurnMs);

      expect(turnMs).toBe(60 * minuteMs);
      expect(besideTurnMs).toBeLessThanOrEqual(maxBesideTurnMs);
      expect(takenBackMs).toBeGreaterThanOrEqual(runMs);
      expect(takeBackAtEpochMs(0, limits, undefined)).toBeGreaterThanOrEqual(takenBackMs);
      // Even when the job waited for as long as its stage may.
      expect(attemptTimeoutMs(stage.waitMs ?? 0)).toBeGreaterThan(
        (stage.waitMs ?? 0) + takeBackAtEpochMs(0, limits, undefined),
      );
    }
  });
});
