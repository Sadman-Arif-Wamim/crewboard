import {
  parseRunnerName,
  runnerProblems,
  type Runner,
  type RunnerCurrentJob,
  type RunnerPairing,
  type RunnerProblem,
} from '@crewboard/domain';
import {
  OrgId,
  ProjectId,
  RunnerId,
  RunnerPairingId,
  StageJobId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import { enginesField } from '../agent-profiles/agent-profile-rows.ts';
import {
  dateField,
  integerField,
  nullableBooleanField,
  nullableDateField,
  nullableStringField,
  stringField,
} from '../rows.ts';
import { ticketKeyFrom } from '../tickets/ticket-refs.ts';

export const runnerColumns =
  'id, org_id, name, approved_by, paired_at, last_seen_at, engines, downloads_dependencies, problem';

export const pairingColumns =
  'id, org_id, name, engines, requested_at, expires_at, failed_code_attempts, approved_by, approved_at, claimed_at, runner_id';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('A stored runner or pairing request does not parse.');
  }
  return result.value;
}

function problemField(row: unknown): RunnerProblem | null {
  const stored = nullableStringField(row, 'problem');
  const problem = runnerProblems.find((known) => known === stored);
  if (stored !== null && problem === undefined) {
    throw new Error('A stored runner’s problem does not parse.');
  }
  return problem ?? null;
}

export function runnerFrom(row: unknown): Runner {
  return {
    id: parsed(RunnerId.parse(stringField(row, 'id'))),
    orgId: parsed(OrgId.parse(stringField(row, 'org_id'))),
    name: parsed(parseRunnerName(stringField(row, 'name'))),
    approvedBy: parsed(UserId.parse(stringField(row, 'approved_by'))),
    pairedAtEpochMs: dateField(row, 'paired_at').getTime(),
    lastSeenAtEpochMs: dateField(row, 'last_seen_at').getTime(),
    engines: enginesField(row),
    downloadsDependencies: nullableBooleanField(row, 'downloads_dependencies'),
    problem: problemField(row),
  };
}

/** A runner and its current job, from the `job_` columns of the registry's list query. */
export function runnerRowFrom(row: unknown): {
  readonly runner: Runner;
  readonly currentJob: RunnerCurrentJob | undefined;
} {
  const jobId = nullableStringField(row, 'job_id');
  const expiresAt = nullableDateField(row, 'job_lease_expires_at');
  return {
    runner: runnerFrom(row),
    currentJob:
      jobId === null || expiresAt === null
        ? undefined
        : {
            jobId: parsed(StageJobId.parse(jobId)),
            projectId: parsed(ProjectId.parse(stringField(row, 'job_project_id'))),
            ticketId: parsed(TicketId.parse(stringField(row, 'job_ticket_id'))),
            ticketKey: ticketKeyFrom(row),
            ticketTitle: stringField(row, 'job_ticket_title'),
            stage: stringField(row, 'job_stage'),
            leaseExpiresAtEpochMs: expiresAt.getTime(),
          },
  };
}

/** A request's state follows from which of its columns are set; the table's checks keep them whole. */
export function pairingFrom(row: unknown): RunnerPairing {
  const base = {
    id: parsed(RunnerPairingId.parse(stringField(row, 'id'))),
    orgId: parsed(OrgId.parse(stringField(row, 'org_id'))),
    name: parsed(parseRunnerName(stringField(row, 'name'))),
    requestedAtEpochMs: dateField(row, 'requested_at').getTime(),
    expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
    engines: enginesField(row),
  };
  const approvedBy = nullableStringField(row, 'approved_by');
  const approvedAt = nullableDateField(row, 'approved_at');
  if (approvedBy === null || approvedAt === null) {
    return {
      ...base,
      status: 'pending',
      failedCodeAttempts: integerField(row, 'failed_code_attempts'),
    };
  }
  const approval = {
    approvedBy: parsed(UserId.parse(approvedBy)),
    approvedAtEpochMs: approvedAt.getTime(),
  };
  const claimedAt = nullableDateField(row, 'claimed_at');
  const runnerId = nullableStringField(row, 'runner_id');
  if (claimedAt === null || runnerId === null) {
    return { ...base, ...approval, status: 'approved' };
  }
  return {
    ...base,
    ...approval,
    status: 'claimed',
    claimedAtEpochMs: claimedAt.getTime(),
    runnerId: parsed(RunnerId.parse(runnerId)),
  };
}
