import {
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  type Clock,
  type IdGenerator,
  type Result,
} from '@crewboard/kernel';
import { simulatedEngine } from '../engine/engine.ts';
import { parseFencingToken, parseLeaseDuration } from '../lease/lease.ts';
import { parseCommitId } from '../project/repository.ts';
import { claimStageJob, type LeasedStageJob } from './stage-job.ts';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

/** A job a runner holds with fencing token 5, and the IDs its run's events carry. */
export function aLeasedJob<C extends Clock>({
  clock,
  ids,
}: {
  readonly clock: C;
  readonly ids: IdGenerator;
}) {
  const job: LeasedStageJob = parsed(
    claimStageJob(
      {
        id: StageJobId.generate(ids),
        orgId: OrgId.generate(ids),
        projectId: ProjectId.generate(ids),
        subject: { kind: 'ticket', ticketId: TicketId.generate(ids) },
        runId: RunId.generate(ids),
        stage: 'build',
        role: 'builder',
        attempt: 1,
        baseCommit: parsed(parseCommitId('c0ffee'.padEnd(40, '0'))),
        baseRunId: null,
        queuedAtEpochMs: clock.nowEpochMs(),
        status: 'queued',
        lease: { status: 'available', fencingToken: parsed(parseFencingToken(4)) },
      },
      { clock, ids },
      {
        runner: RunnerId.generate(ids),
        engine: simulatedEngine,
        durationMs: parsed(parseLeaseDuration(60_000)),
      },
    ),
  ).job;
  const runIds = {
    orgId: job.orgId,
    projectId: job.projectId,
    subject: job.subject,
    runId: job.runId,
    jobId: job.id,
    fencingToken: 5,
  };
  return { clock, ids, job, runIds };
}
