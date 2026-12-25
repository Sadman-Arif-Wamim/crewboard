import { runFailureReasons } from '@crewboard/domain';
import { describe, expect, it } from 'vitest';
import { waitedOutWords } from '../workflows/stage-wait.ts';
import { stageFailureWords } from './failure-words.ts';

describe('stageFailureWords', () => {
  it('names the limit an agent reached', () => {
    expect(stageFailureWords('build', 'step_limit_reached', 3)).toBe(
      'The build stage failed 3 times, the last time because its agent reached a limit: steps.',
    );
  });

  it('has words for every reason, and never shows its code', () => {
    for (const reason of [...runFailureReasons, 'lease_expired', 'superseded', 'no_result']) {
      expect(stageFailureWords('qa', reason, 1)).toMatch(/^The qa stage failed because [^_]+\.$/);
    }
  });

  it('still says something about a reason it does not know', () => {
    expect(stageFailureWords('build', 'constructor', 1)).toBe(
      'The build stage failed because its run ended with constructor.',
    );
  });
});

describe('waitedOutWords', () => {
  it('says how long the stage waited, and which engines it needs when no runner has one', () => {
    const weekMs = 7 * 24 * 3_600_000;

    expect(waitedOutWords('build', weekMs, null)).toBe(
      'No runner took the build stage’s work within 7 days.',
    );
    expect(waitedOutWords('qa', weekMs, ['alt-sim', 'sim'])).toBe(
      'No runner took the qa stage’s work within 7 days. It needs a runner with: alt-sim or sim.',
    );
  });
});
