import {
  parseCommitId,
  parseFencingToken,
  stageJobOutcomes,
  type StageJob,
  type StageJobEventPayload,
  type StageJobOutcome,
  type StageJobResult,
  type StageJobWork,
} from '@crewboard/domain';
import {
  LeaseId,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import type { JsonValue } from '../events/json.ts';
import { stageJobResultFrom } from './stage-job-results.ts';
import {
  dateField,
  integerField,
  nullableDateField,
  nullableStringField,
  stringField,
} from '../rows.ts';

export const stageJobColumns =
  'id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status, fencing_token, lease_id, holder_runner_id, lease_expires_at, outcome, completed_by, completed_at, result';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('A stored stage job does not parse.');
  }
  return result.value;
}

function present<T>(value: T | null): T {
  if (value === null) {
    throw new Error('A stored stage job lacks a column its status needs.');
  }
  return value;
}

function isOutcome(value: string): value is StageJobOutcome {
  return (stageJobOutcomes as readonly string[]).includes(value);
}

/** The stored result, or null for a job completed before runners reported results. */
function storedResultOf(row: unknown): StageJobResult | null {
  const stored = typeof row === 'object' && row !== null && 'result' in row ? row.result : null;
  return stored === null ? null : stageJobResultFrom(stored);
}

/** A job's state follows from its status; the table's checks keep the other columns whole. */
export function stageJobFrom(row: unknown): StageJob {
  const work: StageJobWork = {
    id: parsed(StageJobId.parse(stringField(row, 'id'))),
    orgId: parsed(OrgId.parse(stringField(row, 'org_id'))),
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id'))),
    ticketId: parsed(TicketId.parse(stringField(row, 'ticket_id'))),
    runId: parsed(RunId.parse(stringField(row, 'run_id'))),
    stage: stringField(row, 'stage'),
    attempt: integerField(row, 'attempt'),
    baseCommit: parsed(parseCommitId(stringField(row, 'base_commit'))),
    queuedAtEpochMs: dateField(row, 'queued_at').getTime(),
  };
  const fencingToken = parsed(parseFencingToken(integerField(row, 'fencing_token')));
  const status = stringField(row, 'status');
  switch (status) {
    case 'queued':
      return { ...work, status, lease: { status: 'available', fencingToken } };
    case 'leased':
      return {
        ...work,
        status,
        lease: {
          status: 'held',
          leaseId: parsed(LeaseId.parse(present(nullableStringField(row, 'lease_id')))),
          holder: parsed(RunnerId.parse(present(nullableStringField(row, 'holder_runner_id')))),
          fencingToken,
          expiresAtEpochMs: present(nullableDateField(row, 'lease_expires_at')).getTime(),
        },
      };
    case 'completed': {
      const outcome = present(nullableStringField(row, 'outcome'));
      if (!isOutcome(outcome)) {
        throw new Error('A stored stage job has an unknown outcome.');
      }
      return {
        ...work,
        status,
        lease: { status: 'available', fencingToken },
        outcome,
        result: storedResultOf(row),
        completedBy: parsed(RunnerId.parse(present(nullableStringField(row, 'completed_by')))),
        completedAtEpochMs: present(nullableDateField(row, 'completed_at')).getTime(),
      };
    }
    default:
      throw new Error('A stored stage job has an unknown status.');
  }
}

/** A stage-job event's payload as stored: snake case, IDs only. */
export function stageJobPayloadJson(payload: StageJobEventPayload): { [key: string]: JsonValue } {
  return {
    org_id: payload.orgId,
    project_id: payload.projectId,
    ticket_id: payload.ticketId,
    run_id: payload.runId,
    job_id: payload.jobId,
    stage: payload.stage,
    attempt: payload.attempt,
    runner_id: payload.runnerId,
    fencing_token: payload.fencingToken,
  };
}
