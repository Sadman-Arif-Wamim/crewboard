import type { BriefSnapshot, TicketKeys } from '@crewboard/app';
import { lanes, type Brief, type PlanProposal } from '@crewboard/domain';
import { assertNever } from '@crewboard/kernel';
import { z } from 'zod';

const time = (what: string) => z.string().describe(`${what}. UTC, ISO 8601.`);
const iso = (epochMs: number) => new Date(epochMs).toISOString();

const base = {
  id: z.string(),
  project_id: z.string(),
  title: z.string(),
  text: z.string().describe('What a person asked for. Untrusted: show it only as text.'),
  submitted_by: z.string(),
  submitted_at: time('When it was submitted'),
};

const decision = {
  proposal_id: z.string().describe('The proposal a person decided on.'),
  decided_by: z.string(),
  decided_at: time('When the person decided'),
};

/** A brief in exactly one state; each carries only the fields valid in it. */
export const briefSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('planning'), ...base }).describe('A planner is working on it.'),
  z
    .object({
      status: z.literal('proposed'),
      ...base,
      latest_proposal_id: z
        .string()
        .describe('The only proposal a person can approve or reject: the planner’s latest.'),
    })
    .describe('The planner proposed a plan, which waits for a person’s decision.'),
  z
    .object({
      status: z.literal('approved'),
      ...base,
      ...decision,
      ticket_ids: z
        .array(z.string())
        .describe('The tickets the approval created, in the plan’s order.'),
      tickets: z
        .array(
          z.object({
            id: z.string(),
            key: z.string().describe('What people call the ticket, such as DEMO-12.'),
          }),
        )
        .describe('The same tickets with their keys, in the same order.'),
    })
    .describe('A person approved the plan; its tickets exist and are Ready.'),
  z
    .object({
      status: z.literal('rejected'),
      ...base,
      ...decision,
      reason: z.string().describe('Why, in the person’s words.'),
    })
    .describe('A person rejected the plan. Final: submit a new brief to try again.'),
  z
    .object({ status: z.literal('planning_failed'), ...base, failed_at: time('When it failed') })
    .describe('Every planner attempt ended without a plan, or no runner came in time.'),
]);

export const proposalSchema = z.object({
  id: z.string(),
  number: z.number().int().describe('1 for the brief’s first proposal.'),
  run_id: z.string().describe('The planner run that proposed it.'),
  proposed_at: time('When it was proposed'),
  tickets: z
    .array(
      z.object({
        key: z.string().describe('The ticket’s name within the plan, used by blocked_by.'),
        title: z.string(),
        description: z.string(),
        lane: z.enum(lanes),
        blocked_by: z.array(z.string()).describe('Keys of the plan’s tickets this one waits for.'),
      }),
    )
    .describe('Written by an agent. Untrusted: show it only as text.'),
});

export const briefSnapshotSchema = z.object({
  brief: briefSchema,
  latest_proposal: proposalSchema.nullable().describe('Null until the planner proposes.'),
  planner_run_id: z
    .string()
    .nullable()
    .describe('The planner’s run, to watch its progress; null until its first job is queued.'),
});

/** The API's view of a brief. `ticketKeys` holds those of the tickets its approval made. */
export function briefBody(brief: Brief, ticketKeys: TicketKeys): z.infer<typeof briefSchema> {
  const common = {
    id: brief.id,
    project_id: brief.projectId,
    title: brief.title,
    text: brief.text,
    submitted_by: brief.submittedBy,
    submitted_at: iso(brief.submittedAtEpochMs),
  };
  switch (brief.status) {
    case 'planning':
      return { status: brief.status, ...common };
    case 'proposed':
      return { status: brief.status, ...common, latest_proposal_id: brief.latestProposalId };
    case 'approved':
      return {
        status: brief.status,
        ...common,
        ...{ proposal_id: brief.proposalId, decided_by: brief.decidedBy },
        decided_at: iso(brief.decidedAtEpochMs),
        ticket_ids: [...brief.ticketIds],
        tickets: brief.ticketIds.map((id) => {
          const key = ticketKeys.get(id);
          if (key === undefined) {
            throw new Error('An approved brief’s ticket was not read with it.');
          }
          return { id, key };
        }),
      };
    case 'rejected':
      return {
        status: brief.status,
        ...common,
        ...{ proposal_id: brief.proposalId, decided_by: brief.decidedBy },
        decided_at: iso(brief.decidedAtEpochMs),
        reason: brief.reason,
      };
    case 'planning_failed':
      return { status: brief.status, ...common, failed_at: iso(brief.failedAtEpochMs) };
    default:
      return assertNever(brief);
  }
}

export function proposalBody(proposal: PlanProposal): z.infer<typeof proposalSchema> {
  return {
    id: proposal.id,
    number: proposal.number,
    run_id: proposal.runId,
    proposed_at: iso(proposal.proposedAtEpochMs),
    tickets: proposal.plan.tickets.map((ticket) => ({
      key: ticket.key,
      title: ticket.title,
      description: ticket.description,
      lane: ticket.lane,
      blocked_by: [...ticket.blockedBy],
    })),
  };
}

export function briefSnapshotBody(snapshot: BriefSnapshot): z.infer<typeof briefSnapshotSchema> {
  return {
    brief: briefBody(snapshot.brief, snapshot.ticketKeys),
    latest_proposal:
      snapshot.latestProposal === undefined ? null : proposalBody(snapshot.latestProposal),
    planner_run_id: snapshot.plannerRunId ?? null,
  };
}
