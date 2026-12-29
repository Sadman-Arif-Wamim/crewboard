import { OrgId, ProjectId, RunnerId, StageJobId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { defaultRunnerEngines } from '../engine/engine.ts';
import { aTicketKey } from '../test-builders.ts';
import { runnerWorkStatus, type RunnerCurrentJob } from './current-job.ts';
import { parseRunnerName } from './pairing.ts';
import type { Runner } from './runner.ts';

const lastSeenAtEpochMs = 1_800_000_000_000;
const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: lastSeenAtEpochMs }),
  createSeededRandom(9),
);

function aRunner(): Runner {
  const name = parseRunnerName('build-box');
  if (!name.ok) {
    throw new Error(name.error.message);
  }
  return {
    id: RunnerId.generate(ids),
    orgId: OrgId.generate(ids),
    name: name.value,
    approvedBy: UserId.generate(ids),
    pairedAtEpochMs: lastSeenAtEpochMs,
    lastSeenAtEpochMs,
    ...{ engines: defaultRunnerEngines, downloadsDependencies: null, problem: null },
  };
}

function aJob(leaseExpiresAtEpochMs: number): RunnerCurrentJob {
  return {
    jobId: StageJobId.generate(ids),
    projectId: ProjectId.generate(ids),
    ticketId: TicketId.generate(ids),
    ticketKey: aTicketKey(),
    ticketTitle: 'Add a health endpoint',
    stage: 'build',
    leaseExpiresAtEpochMs,
  };
}

describe('runnerWorkStatus', () => {
  it('is working while the runner’s lease has not run out, however long since it was seen', () => {
    const job = aJob(lastSeenAtEpochMs + 200_000);
    expect(runnerWorkStatus(aRunner(), lastSeenAtEpochMs, job)).toBe('working');
    expect(runnerWorkStatus(aRunner(), lastSeenAtEpochMs + 199_999, job)).toBe('working');
  });

  it('falls back to idle or offline once the lease runs out, or without a job', () => {
    const runner = aRunner();
    const job = aJob(lastSeenAtEpochMs + 30_000);
    expect(runnerWorkStatus(runner, lastSeenAtEpochMs + 30_000, job)).toBe('idle');
    expect(runnerWorkStatus(runner, lastSeenAtEpochMs + 120_000, job)).toBe('offline');
    expect(runnerWorkStatus(runner, lastSeenAtEpochMs, undefined)).toBe('idle');
    expect(runnerWorkStatus(runner, lastSeenAtEpochMs + 120_000, undefined)).toBe('offline');
  });
});
