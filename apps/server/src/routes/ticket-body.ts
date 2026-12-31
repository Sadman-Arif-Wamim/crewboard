import {
  lanes,
  TicketStatus,
  type EngineName,
  type LabelName,
  type Ticket,
} from '@crewboard/domain';
import { assertNever, type TicketId } from '@crewboard/kernel';
import type { OpenAPIV3_1 } from 'openapi-types';
import { z } from 'zod';
import { openApiComponents } from '../http/problems.ts';

/**
 * The API's name for each ticket status: snake case, like lanes and roles. The only place the
 * domain's names are translated.
 */
export const apiTicketStatus = {
  [TicketStatus.Draft]: 'draft',
  [TicketStatus.Ready]: 'ready',
  [TicketStatus.InProgress]: 'in_progress',
  [TicketStatus.InQa]: 'in_qa',
  [TicketStatus.InReview]: 'in_review',
  [TicketStatus.Done]: 'done',
  [TicketStatus.Blocked]: 'blocked',
} as const satisfies Record<TicketStatus, string>;

const time = (what: string) => z.string().describe(`${what}. UTC, ISO 8601.`);

const base = {
  id: z.string(),
  key: z
    .string()
    .describe(
      'What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id.',
    ),
  project_id: z.string(),
  title: z.string(),
  description: z.string().describe('May be empty.'),
  lane: z
    .enum(lanes)
    .describe('The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.'),
  acceptance_criteria: z
    .array(z.string())
    .describe('What must be true of the finished work, in order. Untrusted text. It may be empty.'),
  labels: z
    .array(z.string())
    .describe('The project’s labels it has, for sorting the board. Agents never see them.'),
  revision: z
    .number()
    .int()
    .describe(
      'One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready.',
    ),
  created_at: time('When the ticket was created'),
  blocker_ids: z
    .array(z.string())
    .describe(
      'The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none.',
    ),
};

const waiting = z
  .object({
    engines: z
      .array(z.string())
      .nullable()
      .describe('The engines that may run it, when no paired runner has any of them, else null.'),
  })
  .nullable()
  .describe('Set while its run waits for a runner to take it; null once one has.');

/**
 * A ticket in exactly one state. `status` says which, and each state carries only the fields
 * valid in it, as the domain's ticket types do.
 */
export const ticketSchema = z.discriminatedUnion('status', [
  z
    .object({ status: z.literal(apiTicketStatus.Draft), ...base })
    .describe('Written but not yet ready to be worked on.'),
  z
    .object({
      status: z.literal(apiTicketStatus.Ready),
      ...base,
      ready_at: time('When it became ready'),
    })
    .describe('Ready to start once its blockers are done.'),
  z
    .object({
      status: z.literal(apiTicketStatus.InProgress),
      ...base,
      run_id: z.string().describe('The build run working on it.'),
      started_at: time('When the run started'),
      waiting,
    })
    .describe('Being built by an agent run.'),
  z
    .object({
      status: z.literal(apiTicketStatus.InQa),
      ...base,
      run_id: z.string().describe('The QA run checking it.'),
      qa_started_at: time('When QA started'),
      waiting,
    })
    .describe('Being checked by a QA run.'),
  z
    .object({
      status: z.literal(apiTicketStatus.InReview),
      ...base,
      review_requested_at: time('When review was requested'),
    })
    .describe('Waiting for a person to review it.'),
  z
    .object({
      status: z.literal(apiTicketStatus.Done),
      ...base,
      approved_by: z.string().describe('The person who approved it.'),
      done_at: time('When it was approved'),
    })
    .describe('Approved by a person. Final.'),
  z
    .object({
      status: z.literal(apiTicketStatus.Blocked),
      ...base,
      reason: z.string().describe('Why it is blocked.'),
      blocked_at: time('When it was blocked'),
    })
    .describe('Stopped for a stated reason until someone unblocks it.'),
]);

export type TicketBody = z.input<typeof ticketSchema>;

// Published once as the `Ticket` component, so every route that answers with a ticket refers to
// it. Routes must use `ticketSchema` itself: `.describe()` makes a copy the registry does not
// know, which would be inlined again.
openApiComponents.add(ticketSchema, { id: 'Ticket' });

/**
 * The `Ticket` component. Safe to cast: OpenAPI 3.1's schema object is JSON Schema 2020-12, the
 * dialect generated here; the `$schema` keyword is dropped as the document sets it.
 */
export const ticketJsonSchema = Object.fromEntries(
  Object.entries(z.toJSONSchema(ticketSchema, { target: 'draft-2020-12', io: 'output' })).filter(
    ([keyword]) => keyword !== '$schema',
  ),
) as OpenAPIV3_1.SchemaObject;

function iso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/** What a ticket is linked to, read with it. */
export interface TicketLinks {
  readonly blockerIds: readonly TicketId[];
  readonly labels: readonly LabelName[];
}

/**
 * The API's view of a ticket and its links: the fields of its state, and no others.
 * `waitingFor` is given only while its run waits for a runner.
 */
export function ticketBody(
  ticket: Ticket,
  { blockerIds, labels }: TicketLinks,
  waitingFor?: readonly EngineName[] | null,
): TicketBody {
  const waiting =
    waitingFor === undefined ? null : { engines: waitingFor === null ? null : [...waitingFor] };
  const shared = {
    id: ticket.id,
    key: ticket.key,
    project_id: ticket.projectId,
    title: ticket.title,
    description: ticket.description,
    lane: ticket.lane,
    acceptance_criteria: [...ticket.acceptanceCriteria],
    labels: [...labels],
    revision: ticket.revision,
    created_at: iso(ticket.createdAtEpochMs),
    blocker_ids: [...blockerIds],
  };
  switch (ticket.status) {
    case TicketStatus.Draft:
      return { status: apiTicketStatus.Draft, ...shared };
    case TicketStatus.Ready:
      return { status: apiTicketStatus.Ready, ...shared, ready_at: iso(ticket.readyAtEpochMs) };
    case TicketStatus.InProgress:
      return {
        status: apiTicketStatus.InProgress,
        ...shared,
        run_id: ticket.runId,
        started_at: iso(ticket.startedAtEpochMs),
        waiting,
      };
    case TicketStatus.InQa:
      return {
        status: apiTicketStatus.InQa,
        ...shared,
        run_id: ticket.runId,
        qa_started_at: iso(ticket.qaStartedAtEpochMs),
        waiting,
      };
    case TicketStatus.InReview:
      return {
        status: apiTicketStatus.InReview,
        ...shared,
        review_requested_at: iso(ticket.reviewRequestedAtEpochMs),
      };
    case TicketStatus.Done:
      return {
        status: apiTicketStatus.Done,
        ...shared,
        approved_by: ticket.approvedBy,
        done_at: iso(ticket.doneAtEpochMs),
      };
    case TicketStatus.Blocked:
      return {
        status: apiTicketStatus.Blocked,
        ...shared,
        reason: ticket.reason,
        blocked_at: iso(ticket.blockedAtEpochMs),
      };
    default:
      return assertNever(ticket);
  }
}
