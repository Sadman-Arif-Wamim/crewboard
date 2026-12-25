import {
  agentRoles,
  parseCommitId,
  parseEngineName,
  parseFencingToken,
  stageJobAbandonReasons,
  stageJobOutcomes,
  type AgentRole,
  type EngineName,
  type RunLimits,
  type StageAttemptPayload,
  type StageJob,
  type StageJobAbandonReason,
  type StageJobEventPayload,
  type StageJobOutcome,
  type StageJobResult,
  type StageJobSubject,
  type StageJobWork,
} from '@crewboard/domain';
import {
  BriefId,
  LeaseId,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import { runLimitsFrom } from '../agent-profiles/agent-profile-rows.ts';
import type { JsonValue } from '../events/json.ts';
import { stageJobResultFrom } from './stage-job-results.ts';
import {
  dateField,
  integerField,
  jsonField,
  nullableDateField,
  nullableIntegerField,
  nullableStringField,
  stringField,
} from '../rows.ts';

export const stageJobColumns =
  'id, org_id, project_id, ticket_id, brief_id, run_id, stage, role, attempt, base_commit, base_run_id, queued_at, status, fencing_token, lease_id, holder_runner_id, lease_expires_at, outcome, completed_by, completed_at, result, abandoned_at, abandon_reason, engine, contract_version, limits, take_back_at';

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

function isAbandonReason(value: string): value is StageJobAbandonReason {
  return (stageJobAbandonReasons as readonly string[]).includes(value);
}

/** The stored result, or null for a job completed before runners reported results. */
function storedResultOf(row: unknown): StageJobResult | null {
  const stored = typeof row === 'object' && row !== null && 'result' in row ? row.result : null;
  return stored === null ? null : stageJobResultFrom(stored);
}

/** Whom a stored job works for: the table's check keeps exactly one of the two set. */
function subjectFrom(row: unknown): StageJobSubject {
  const ticketId = nullableStringField(row, 'ticket_id');
  return ticketId === null
    ? {
        kind: 'brief',
        briefId: parsed(BriefId.parse(present(nullableStringField(row, 'brief_id')))),
      }
    : { kind: 'ticket', ticketId: parsed(TicketId.parse(ticketId)) };
}

/** The columns that store whom a job works for, as values for `ticket_id, brief_id`. */
export function subjectColumns(subject: StageJobSubject): readonly [string | null, string | null] {
  return subject.kind === 'ticket' ? [subject.ticketId, null] : [null, subject.briefId];
}

/** Whom an event of a job is about, as stored: `ticket_id` or `brief_id` (ADR 0037). */
export function subjectJson(subject: StageJobSubject): { [key: string]: JsonValue } {
  return subject.kind === 'ticket'
    ? { ticket_id: subject.ticketId }
    : { brief_id: subject.briefId };
}

/**
 * The role a job needs, in SQL. A job queued by the release before roles were recorded has none
 * stored, so it follows from the job's brief or its stage's name (pipeline-spec), as it does there.
 */
export const roleSql =
  "coalesce(role, CASE WHEN brief_id IS NOT NULL THEN 'planner' WHEN stage = 'qa' THEN 'qa' ELSE 'builder' END)";

function isRole(value: string): value is AgentRole {
  return (agentRoles as readonly string[]).includes(value);
}

/** The same rule as `roleSql`, for a row read. */
function roleFrom(row: unknown, subject: StageJobSubject, stage: string): AgentRole {
  const stored = nullableStringField(row, 'role');
  if (stored === null) {
    return subject.kind === 'brief' ? 'planner' : stage === 'qa' ? 'qa' : 'builder';
  }
  if (!isRole(stored)) {
    throw new Error('A stored stage job has an unknown role.');
  }
  return stored;
}

/** The engine of the job's last claim; null before one, or before engines were recorded. */
function engineFrom(row: unknown): EngineName | null {
  const stored = nullableStringField(row, 'engine');
  return stored === null ? null : parsed(parseEngineName(stored));
}

/** The contract version of the job's last claim; null before one, or before it was recorded. */
function contractVersionFrom(row: unknown): number | null {
  return nullableIntegerField(row, 'contract_version');
}

/** What the job's last claim let its run use; null before one, or before limits were recorded. */
export function limitsFrom(row: unknown): RunLimits | null {
  const stored = jsonField(row, 'limits');
  return stored === null ? null : runLimitsFrom(stored);
}

/** A job's state follows from its status; the table's checks keep the other columns whole. */
export function stageJobFrom(row: unknown): StageJob {
  const baseRunId = nullableStringField(row, 'base_run_id');
  const subject = subjectFrom(row);
  const stage = stringField(row, 'stage');
  const work: StageJobWork = {
    id: parsed(StageJobId.parse(stringField(row, 'id'))),
    orgId: parsed(OrgId.parse(stringField(row, 'org_id'))),
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id'))),
    subject,
    runId: parsed(RunId.parse(stringField(row, 'run_id'))),
    stage,
    role: roleFrom(row, subject, stage),
    attempt: integerField(row, 'attempt'),
    baseCommit: parsed(parseCommitId(stringField(row, 'base_commit'))),
    baseRunId: baseRunId === null ? null : parsed(RunId.parse(baseRunId)),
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
        engine: engineFrom(row),
        contractVersion: contractVersionFrom(row),
        limits: limitsFrom(row),
        takeBackAtEpochMs: nullableDateField(row, 'take_back_at')?.getTime() ?? null,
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
        engine: engineFrom(row),
        contractVersion: contractVersionFrom(row),
        outcome,
        result: storedResultOf(row),
        completedBy: parsed(RunnerId.parse(present(nullableStringField(row, 'completed_by')))),
        completedAtEpochMs: present(nullableDateField(row, 'completed_at')).getTime(),
      };
    }
    case 'abandoned': {
      const reason = present(nullableStringField(row, 'abandon_reason'));
      if (!isAbandonReason(reason)) {
        throw new Error('A stored stage job was abandoned for an unknown reason.');
      }
      return {
        ...work,
        status,
        lease: { status: 'available', fencingToken },
        engine: engineFrom(row),
        contractVersion: contractVersionFrom(row),
        reason,
        abandonedAtEpochMs: present(nullableDateField(row, 'abandoned_at')).getTime(),
      };
    }
    default:
      throw new Error('A stored stage job has an unknown status.');
  }
}

/** The payload of an event about a stage's attempt, as stored: snake case, IDs only. */
export function stageAttemptPayloadJson(payload: StageAttemptPayload): {
  [key: string]: JsonValue;
} {
  return {
    org_id: payload.orgId,
    project_id: payload.projectId,
    ...subjectJson(payload.subject),
    run_id: payload.runId,
    job_id: payload.jobId,
    stage: payload.stage,
    attempt: payload.attempt,
  };
}

/** The payload of an event a runner caused on a stage job, as stored. */
export function stageJobPayloadJson(payload: StageJobEventPayload): { [key: string]: JsonValue } {
  return {
    ...stageAttemptPayloadJson(payload),
    runner_id: payload.runnerId,
    fencing_token: payload.fencingToken,
  };
}
