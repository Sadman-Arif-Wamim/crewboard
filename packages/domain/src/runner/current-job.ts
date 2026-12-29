import type { ProjectId, StageJobId, TicketId } from '@crewboard/kernel';
import type { TicketKey } from '../ticket/ticket-key.ts';
import { runnerStatus, type Runner, type RunnerStatus } from './runner.ts';

/** The stage job a runner holds an unexpired lease on, as the Agents page shows it. */
export interface RunnerCurrentJob {
  readonly jobId: StageJobId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly ticketKey: TicketKey;
  readonly ticketTitle: string;
  readonly stage: string;
  readonly leaseExpiresAtEpochMs: number;
}

/** What a runner is doing: working on a stage job, or else idle or offline. */
export type RunnerWorkStatus = 'working' | RunnerStatus;

/**
 * A runner's status at `nowEpochMs`: working while it holds an unexpired lease on a stage job,
 * whenever it was last seen, and otherwise idle or offline by when it was last seen.
 */
export function runnerWorkStatus(
  runner: Runner,
  nowEpochMs: number,
  currentJob: RunnerCurrentJob | undefined,
): RunnerWorkStatus {
  if (currentJob !== undefined && nowEpochMs < currentJob.leaseExpiresAtEpochMs) {
    return 'working';
  }
  return runnerStatus(runner, nowEpochMs);
}
