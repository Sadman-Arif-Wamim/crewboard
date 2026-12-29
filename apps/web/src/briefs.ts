// Briefs and the planner's plans, as the board shows them (ADR 0037). A plan is written by an
// agent: its titles and descriptions are untrusted, and the board shows them only as text. A
// person's decision names exactly the proposal shown; the buttons turn pending at once, and say
// "Approved" or "Rejected" only once the server has recorded it.
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import type {
  Api,
  Brief,
  BriefPlace,
  NewBrief,
  PlanChoice,
  PlanProposal,
  PlannedTicket,
  Refusal,
} from './api.ts';

export function briefsQueryKey(organizationId: string, projectId: string) {
  return ['briefs', organizationId, projectId] as const;
}

/** A project's briefs, newest first, a page at a time. */
export function briefsQuery(api: Api, organizationId: string, projectId: string) {
  return infiniteQueryOptions({
    queryKey: briefsQueryKey(organizationId, projectId),
    queryFn: ({ pageParam }) => api.briefs(organizationId, projectId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function briefQueryKey(place: BriefPlace) {
  return ['brief', place.organizationId, place.projectId, place.briefId] as const;
}

/** A brief, its latest proposal and its planner run, with the seq it was read at. */
export function briefQuery(api: Api, place: BriefPlace) {
  return queryOptions({ queryKey: briefQueryKey(place), queryFn: () => api.brief(place) });
}

// The server's rules, repeated as hints so most mistakes show before sending. The server still
// decides, and its answer is shown the same way.
export const maxBriefTitleLength = 200;
export const maxBriefTextLength = 20_000;
export const maxReasonLength = 4_000;

/** Code points, as the server counts them, so an emoji counts once. */
function codePoints(text: string): number {
  return Array.from(text).length;
}

export type BriefField = 'title' | 'text';
export type BriefFieldErrors = Partial<Record<BriefField, string>>;

/** Why a brief cannot be sent, field by field; empty when it can. */
export function checkBrief(brief: NewBrief): BriefFieldErrors {
  const errors: BriefFieldErrors = {};
  const title = brief.title.trim();
  const text = brief.text.trim();
  if (title === '') {
    errors.title = 'Give the brief a title.';
  } else if (codePoints(title) > maxBriefTitleLength) {
    errors.title = `Keep the title to ${String(maxBriefTitleLength)} characters.`;
  }
  if (text === '') {
    errors.text = 'Say what you want built.';
  } else if (codePoints(text) > maxBriefTextLength) {
    errors.text = `Keep the brief to ${String(maxBriefTextLength)} characters.`;
  }
  return errors;
}

/** Why the server refused a brief: on a field, or for the whole form. */
export function refusalOfSubmit(
  refusal: Refusal,
): { readonly field: BriefField; readonly message: string } | { readonly message: string } {
  switch (refusal.code) {
    case 'InvalidName':
      return { field: 'title', message: refusal.detail ?? 'The title can’t be used as it is.' };
    case 'InvalidBriefText':
      return { field: 'text', message: refusal.detail ?? 'The brief can’t be sent as it is.' };
    case 'RepositoryNotReady':
      return { message: 'The project’s repository is not ready. Submit the brief once it is.' };
    case 'ProjectNotFound':
      return { message: 'This project no longer exists.' };
    case undefined:
    default:
      return { message: 'The brief wasn’t submitted. Try again.' };
  }
}

/** Why a reason cannot be sent, in words; undefined when it can. */
export function checkReason(reason: string): string | undefined {
  const trimmed = reason.trim();
  if (trimmed === '') {
    return 'Say why, so the next brief can do better.';
  }
  if (codePoints(trimmed) > maxReasonLength) {
    return `Keep it to ${String(maxReasonLength)} characters.`;
  }
  return undefined;
}

/**
 * One decision as sent, with its Idempotency-Key. The same choice sent again after a failure
 * reuses the key, so a retry after a lost answer never decides twice; any other choice is a new
 * attempt with a new key.
 */
export interface SentPlanDecision {
  readonly choice: PlanChoice;
  readonly key: string;
}

function sameChoice(a: PlanChoice, b: PlanChoice): boolean {
  return (
    a.kind === b.kind &&
    a.proposalId === b.proposalId &&
    (a.kind === 'approve' || (b.kind === 'reject' && a.reason === b.reason))
  );
}

/** The decision to send for `choice`: the last one again if it is the same choice. */
export function planDecisionToSend(
  last: SentPlanDecision | undefined,
  choice: PlanChoice,
  newKey: () => string,
): SentPlanDecision {
  return last !== undefined && sameChoice(last.choice, choice) ? last : { choice, key: newKey() };
}

/** What the brief's decision is, in the words its button turns into; undefined until decided. */
export function confirmedPlanWords(brief: Brief): string | undefined {
  switch (brief.status) {
    case 'approved':
      return 'Approved';
    case 'rejected':
      return 'Rejected';
    case 'planning':
    case 'proposed':
    case 'planning_failed':
      return undefined;
  }
}

/** Why the server refused a decision, in words a person can act on. */
export function planRefusalMessage(refusal: Refusal): string {
  switch (refusal.code) {
    case 'ProposalSuperseded':
      return 'The planner proposed a new plan since you looked. Read the new plan before deciding.';
    case 'BriefDecided':
      return 'This brief was already decided, or has no plan to decide on.';
    case 'InvalidPlanRejectionReason':
      return refusal.detail ?? 'The reason can’t be sent as it is.';
    case 'BriefNotFound':
    case 'PlanProposalNotFound':
      return 'This brief or its plan no longer exists.';
    case undefined:
    default:
      return 'The decision wasn’t recorded. Try again.';
  }
}

/** A brief's state, in a few words. */
export function briefStatusWords(brief: Brief): string {
  switch (brief.status) {
    case 'planning':
      return 'Planning';
    case 'proposed':
      return 'Plan ready';
    case 'approved':
      return 'Approved';
    case 'rejected':
      return 'Rejected';
    case 'planning_failed':
      return 'Planning failed';
  }
}

/** The board's lanes, in the order a plan is shown. */
export const laneOrder = [
  'backend',
  'frontend',
  'infra',
  'docs',
] as const satisfies readonly PlannedTicket['lane'][];

export interface PlanLane {
  readonly lane: PlannedTicket['lane'];
  readonly tickets: readonly PlannedTicket[];
}

/** The plan's tickets by lane, in lane order, each lane keeping the plan's order. */
export function planLanes(proposal: PlanProposal): readonly PlanLane[] {
  return laneOrder
    .map((lane) => ({ lane, tickets: proposal.tickets.filter((ticket) => ticket.lane === lane) }))
    .filter((group) => group.tickets.length > 0);
}

/**
 * The ticket made from each of the plan's, by the name it has within the plan; empty until that
 * plan is approved. An approval lists its tickets in the plan's order.
 */
export function madeTickets(
  brief: Brief,
  proposal: PlanProposal,
): ReadonlyMap<string, { readonly id: string; readonly key: string }> {
  if (brief.status !== 'approved' || brief.proposal_id !== proposal.id) {
    return new Map();
  }
  return new Map(
    proposal.tickets.flatMap((planned, index) => {
      const made = brief.tickets[index];
      return made === undefined ? [] : [[planned.key, made] as const];
    }),
  );
}

/** The titles of the plan's tickets `ticket` waits for, in its blockers' order. */
export function waitsForTitles(ticket: PlannedTicket, proposal: PlanProposal): readonly string[] {
  const titleByKey = new Map(proposal.tickets.map((planned) => [planned.key, planned.title]));
  // A key the plan does not hold cannot pass the server's checks; it is shown as it is.
  return ticket.blocked_by.map((key) => titleByKey.get(key) ?? key);
}
