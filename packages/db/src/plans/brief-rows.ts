// Briefs and proposals as stored, and back. What a person or an agent wrote is parsed again on
// every read, so a row that no longer parses is a fault, never shown.
import type { TicketKeys } from '@crewboard/app';
import {
  parseBriefText,
  parseBriefTitle,
  parsePlanDraft,
  parsePlanRejectionReason,
  type Brief,
  type PlanProposal,
} from '@crewboard/domain';
import {
  BriefId,
  PlanProposalId,
  ProjectId,
  RunId,
  StageJobId,
  TicketId,
  UserId,
  assertNever,
  type OrgId,
  type Result,
} from '@crewboard/kernel';
import {
  dateField,
  integerField,
  jsonField,
  nullableDateField,
  nullableStringField,
  stringField,
} from '../rows.ts';
import { ticketKeysOf } from '../tickets/ticket-refs.ts';
import type { queryRunnerOf } from '../transaction.ts';

type QueryRunner = ReturnType<typeof queryRunnerOf>;

export const briefColumns =
  'id, project_id, title, body, submitted_by, submitted_at, status, proposal_id, decided_by, decided_at, reject_reason, failed_at';

/**
 * The tickets each approval created, from its plan.approved event, so upcasters must keep these
 * keys. One query for every approved brief asked about, through
 * events_org_id_plan_approved_brief_id_idx.
 */
export const approvedTicketsSql = `SELECT payload->>'brief_id' AS brief_id, payload->'ticket_ids' AS ticket_ids
FROM events
WHERE org_id = $1 AND type = 'plan.approved' AND payload->>'brief_id' = ANY($2::text[])`;

export const proposalColumns =
  'id, brief_id, project_id, number, job_id, run_id, plan, proposed_at';

function parsed<T>(result: Result<T, unknown>, what: string): T {
  if (!result.ok) {
    throw new Error(`A stored ${what} does not parse.`);
  }
  return result.value;
}

function present<T>(value: T | null): T {
  if (value === null) {
    throw new Error('A stored brief lacks a column its status needs.');
  }
  return value;
}

function ticketIdsFrom(value: unknown): readonly TicketId[] {
  if (!Array.isArray(value)) {
    throw new Error('A stored approval lists no tickets.');
  }
  return value.map((id: unknown) => parsed(TicketId.parse(String(id)), 'ticket ID'));
}

/** The keys of the tickets that these briefs' approvals made. */
export function ticketKeysOfBriefs(
  runner: QueryRunner,
  orgId: OrgId,
  briefs: readonly Brief[],
): Promise<TicketKeys> {
  const made = briefs.flatMap((brief) => (brief.status === 'approved' ? brief.ticketIds : []));
  return ticketKeysOf(runner, orgId, made);
}

/** Briefs from their rows, each approved one with the tickets its approval created. */
export async function briefsFrom(
  runner: QueryRunner,
  orgId: OrgId,
  rows: readonly unknown[],
): Promise<Brief[]> {
  const approved = rows
    .filter((row) => stringField(row, 'status') === 'approved')
    .map((row) => stringField(row, 'id'));
  const found =
    approved.length === 0 ? [] : (await runner.query(approvedTicketsSql, [orgId, approved])).rows;
  const tickets = new Map(
    found.map((row) => [stringField(row, 'brief_id'), jsonField(row, 'ticket_ids')]),
  );
  return rows.map((row) => briefFrom(row, tickets.get(stringField(row, 'id'))));
}

function briefFrom(row: unknown, ticketIds: unknown): Brief {
  const base = {
    id: parsed(BriefId.parse(stringField(row, 'id')), 'brief ID'),
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id')), 'project ID'),
    title: parsed(parseBriefTitle(stringField(row, 'title')), 'brief title'),
    text: parsed(parseBriefText(stringField(row, 'body')), 'brief'),
    submittedBy: parsed(UserId.parse(stringField(row, 'submitted_by')), 'user ID'),
    submittedAtEpochMs: dateField(row, 'submitted_at').getTime(),
  };
  const proposalId = () =>
    parsed(PlanProposalId.parse(present(nullableStringField(row, 'proposal_id'))), 'proposal ID');
  const decision = () => ({
    proposalId: proposalId(),
    decidedBy: parsed(UserId.parse(present(nullableStringField(row, 'decided_by'))), 'user ID'),
    decidedAtEpochMs: present(nullableDateField(row, 'decided_at')).getTime(),
  });
  const status = stringField(row, 'status');
  switch (status) {
    case 'planning':
      return { ...base, status };
    case 'proposed':
      return { ...base, status, latestProposalId: proposalId() };
    case 'approved':
      return { ...base, status, ...decision(), ticketIds: ticketIdsFrom(ticketIds) };
    case 'rejected':
      return {
        ...base,
        status,
        ...decision(),
        reason: parsed(
          parsePlanRejectionReason(present(nullableStringField(row, 'reject_reason'))),
          'rejection reason',
        ),
      };
    case 'planning_failed':
      return {
        ...base,
        status,
        failedAtEpochMs: present(nullableDateField(row, 'failed_at')).getTime(),
      };
    default:
      throw new Error('A stored brief has an unknown status.');
  }
}

/** The values of the columns a brief's status sets, after `org_id, id`, for a conditional update. */
export function briefStateValues(brief: Brief): readonly unknown[] {
  const at = (epochMs: number) => new Date(epochMs);
  switch (brief.status) {
    case 'planning':
      return [brief.status, null, null, null, null, null];
    case 'proposed':
      return [brief.status, brief.latestProposalId, null, null, null, null];
    case 'approved':
      return [
        brief.status,
        brief.proposalId,
        brief.decidedBy,
        at(brief.decidedAtEpochMs),
        null,
        null,
      ];
    case 'rejected':
      return [
        ...[brief.status, brief.proposalId, brief.decidedBy, at(brief.decidedAtEpochMs)],
        ...[brief.reason, null],
      ];
    case 'planning_failed':
      return [brief.status, null, null, null, null, at(brief.failedAtEpochMs)];
    default:
      return assertNever(brief);
  }
}

export function proposalFrom(row: unknown): PlanProposal {
  return {
    id: parsed(PlanProposalId.parse(stringField(row, 'id')), 'proposal ID'),
    briefId: parsed(BriefId.parse(stringField(row, 'brief_id')), 'brief ID'),
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id')), 'project ID'),
    number: integerField(row, 'number'),
    jobId: parsed(StageJobId.parse(stringField(row, 'job_id')), 'job ID'),
    runId: parsed(RunId.parse(stringField(row, 'run_id')), 'run ID'),
    plan: parsed(parsePlanDraft(jsonField(row, 'plan')), 'plan'),
    proposedAtEpochMs: dateField(row, 'proposed_at').getTime(),
  };
}
