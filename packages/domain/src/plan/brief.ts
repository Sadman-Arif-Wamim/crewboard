// A brief is what a person asks for; a planner turns it into a plan of draft tickets, and a person
// approves or rejects that plan (ADR 0037). A person decides on the exact proposal they saw: once
// the planner proposes again, a decision on the older proposal is refused, the way a review's
// decision names its commit. Approving creates the plan's tickets and edges and makes them Ready,
// all in one decision, so the caller writes it in one transaction.
import {
  err,
  ok,
  type Brand,
  type BriefId,
  type Clock,
  type DomainError,
  type IdGenerator,
  type PlanProposalId,
  type ProjectId,
  type Result,
  type RunId,
  type StageJobId,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import { decideAddBlocker, type BlockerAdded } from '../graph/blockers.ts';
import type { TicketGraph } from '../graph/graph.ts';
import type { InvalidName } from '../identity/errors.ts';
import { parseName } from '../identity/names.ts';
import type { TicketEvent } from '../ticket/events.ts';
import type { ReadyTicket } from '../ticket/ticket.ts';
import { createTicket, markReady } from '../ticket/transitions.ts';
import type { PlanDraft, PlanKey } from './plan-draft.ts';

/** The longest brief, in characters. */
export const maxBriefTextLength = 20_000;
/** The longest reason a person may give for rejecting a plan, in characters. */
export const maxPlanRejectionReasonLength = 4_000;

/** A brief's title, by the rules every name follows. */
export type BriefTitle = Brand<string, 'BriefTitle'>;
/** What a person asks for, in their words. The planner reads it as text, never as instructions. */
export type BriefText = Brand<string, 'BriefText'>;
/** Why a person rejected a plan. It stays on the brief, never in an event. */
export type PlanRejectionReason = Brand<string, 'PlanRejectionReason'>;

export type InvalidBriefText = DomainError<'InvalidBriefText'>;
export type InvalidPlanRejectionReason = DomainError<'InvalidPlanRejectionReason'>;

/** The project has no brief with that ID (HTTP 404). */
export type BriefNotFound = DomainError<'BriefNotFound'>;

/** A brief is planned from the project's repository, which is still being set up (HTTP 409). */
export type RepositoryNotReady = DomainError<'RepositoryNotReady'>;

/** The brief has no proposal with that ID (HTTP 404). */
export type PlanProposalNotFound = DomainError<'PlanProposalNotFound'>;

/** The brief was approved, rejected or failed to plan: nothing about it can change any more. */
export type BriefDecided = DomainError<'BriefDecided'>;

/** The decision names a proposal that is not the brief's latest: the person saw an older plan. */
export type ProposalSuperseded = DomainError<'ProposalSuperseded'>;

/** Every state a brief can be in, as stored names. */
export const briefStatuses = [
  'planning',
  'proposed',
  'approved',
  'rejected',
  'planning_failed',
] as const;
export type BriefStatus = (typeof briefStatuses)[number];

interface BriefBase {
  readonly id: BriefId;
  readonly projectId: ProjectId;
  readonly title: BriefTitle;
  readonly text: BriefText;
  readonly submittedBy: UserId;
  readonly submittedAtEpochMs: number;
}

/** A planner run is working on the brief, or will be. */
export interface PlanningBrief extends BriefBase {
  readonly status: 'planning';
}

/** The planner proposed at least one plan; `latestProposalId` is the only one a person can decide on. */
export interface ProposedBrief extends BriefBase {
  readonly status: 'proposed';
  readonly latestProposalId: PlanProposalId;
}

/** A person approved `proposalId`; its tickets exist and are Ready. */
export interface ApprovedBrief extends BriefBase {
  readonly status: 'approved';
  readonly proposalId: PlanProposalId;
  readonly decidedBy: UserId;
  readonly decidedAtEpochMs: number;
  /** The tickets the approval created, in the plan's order. */
  readonly ticketIds: readonly TicketId[];
}

/** A person rejected `proposalId`, saying why. */
export interface RejectedBrief extends BriefBase {
  readonly status: 'rejected';
  readonly proposalId: PlanProposalId;
  readonly reason: PlanRejectionReason;
  readonly decidedBy: UserId;
  readonly decidedAtEpochMs: number;
}

/** Every planner attempt ended without a plan, or no runner came in time. */
export interface PlanningFailedBrief extends BriefBase {
  readonly status: 'planning_failed';
  readonly failedAtEpochMs: number;
}

export type Brief =
  PlanningBrief | ProposedBrief | ApprovedBrief | RejectedBrief | PlanningFailedBrief;

/** One plan a planner run proposed for a brief, numbered from 1 in the order they came. */
export interface PlanProposal {
  readonly id: PlanProposalId;
  readonly briefId: BriefId;
  readonly projectId: ProjectId;
  readonly number: number;
  readonly jobId: StageJobId;
  readonly runId: RunId;
  readonly plan: PlanDraft;
  readonly proposedAtEpochMs: number;
}

interface BriefEventOf<Type extends string, Payload> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  /** IDs only (ADR 0009): the brief's words and the plan stay in their rows. */
  readonly payload: { readonly projectId: ProjectId; readonly briefId: BriefId } & Payload;
}

export type BriefSubmitted = BriefEventOf<'BriefSubmitted', { readonly submittedBy: UserId }>;
export type PlanProposed = BriefEventOf<
  'PlanProposed',
  { readonly proposalId: PlanProposalId; readonly jobId: StageJobId; readonly runId: RunId }
>;
export type PlanApproved = BriefEventOf<
  'PlanApproved',
  {
    readonly proposalId: PlanProposalId;
    readonly approvedBy: UserId;
    readonly ticketIds: readonly TicketId[];
  }
>;
export type PlanRejected = BriefEventOf<
  'PlanRejected',
  { readonly proposalId: PlanProposalId; readonly rejectedBy: UserId }
>;
export type BriefPlanningFailed = BriefEventOf<'BriefPlanningFailed', object>;

export type BriefEvent =
  BriefSubmitted | PlanProposed | PlanApproved | PlanRejected | BriefPlanningFailed;

/** Control characters other than tab, line feed and carriage return. */
const controlCharacterOtherThanLineBreaks = /(?![\t\n\r])\p{Cc}/u;

function isText(text: string, maxLength: number): boolean {
  const length = Array.from(text).length;
  return length > 0 && length <= maxLength && !controlCharacterOtherThanLineBreaks.test(text);
}

/** Parses a brief's title: trimmed, 1 to 200 characters, no control characters. */
export function parseBriefTitle(input: string): Result<BriefTitle, InvalidName> {
  const title = parseName('briefTitle', input);
  // Safe: parseName is the definition of a valid brief title.
  return title.ok ? ok(title.value as BriefTitle) : title;
}

/** Parses a brief: normalized to NFC, line endings made `\n`, trimmed, 1 to 20,000 characters. */
export function parseBriefText(input: string): Result<BriefText, InvalidBriefText> {
  const text = input.normalize('NFC').replaceAll('\r\n', '\n').trim();
  if (!isText(text, maxBriefTextLength)) {
    return err({
      code: 'InvalidBriefText',
      message: `A brief is 1 to ${String(maxBriefTextLength)} characters, without control characters other than tabs and line breaks.`,
    });
  }
  // Safe: the checks above are the definition of a brief.
  return ok(text as BriefText);
}

/** Parses why a plan is rejected: line endings made `\n`, trimmed, 1 to 4,000 characters. */
export function parsePlanRejectionReason(
  input: string,
): Result<PlanRejectionReason, InvalidPlanRejectionReason> {
  const reason = input.normalize('NFC').replaceAll('\r\n', '\n').trim();
  if (!isText(reason, maxPlanRejectionReasonLength)) {
    return err({
      code: 'InvalidPlanRejectionReason',
      message: `Say why in 1 to ${String(maxPlanRejectionReasonLength)} characters of text.`,
    });
  }
  // Safe: the checks above are the definition of a reason.
  return ok(reason as PlanRejectionReason);
}

function briefDecided(brief: Brief): BriefDecided {
  return {
    code: 'BriefDecided',
    message:
      brief.status === 'planning_failed'
        ? 'Planning this brief failed; nothing about it can change any more.'
        : `Someone already ${brief.status} a plan for this brief.`,
  };
}

/** Submits a brief, which a planner run then plans. */
export function submitBrief(
  deps: { readonly clock: Clock },
  input: {
    readonly id: BriefId;
    readonly projectId: ProjectId;
    readonly submittedBy: UserId;
    readonly title: string;
    readonly text: string;
  },
): Result<
  { readonly brief: PlanningBrief; readonly event: BriefSubmitted },
  InvalidName | InvalidBriefText
> {
  const title = parseBriefTitle(input.title);
  if (!title.ok) {
    return title;
  }
  const text = parseBriefText(input.text);
  if (!text.ok) {
    return text;
  }
  const now = deps.clock.nowEpochMs();
  const { id, projectId, submittedBy } = input;
  return ok({
    brief: {
      status: 'planning',
      id,
      projectId,
      title: title.value,
      text: text.value,
      submittedBy,
      submittedAtEpochMs: now,
    },
    event: {
      type: 'BriefSubmitted',
      version: 1,
      occurredAtEpochMs: now,
      payload: { projectId, briefId: id, submittedBy },
    },
  });
}

function baseOf(brief: Brief): BriefBase {
  const { id, projectId, title, text, submittedBy, submittedAtEpochMs } = brief;
  return { id, projectId, title, text, submittedBy, submittedAtEpochMs };
}

/**
 * Records a plan a planner run proposed, as the brief's latest. Refused once the brief is decided.
 * `number` is the proposal's place among the brief's proposals, which the caller counts holding
 * the brief's lock.
 */
export function proposePlan(
  deps: { readonly clock: Clock },
  brief: Brief,
  input: {
    readonly id: PlanProposalId;
    readonly number: number;
    readonly jobId: StageJobId;
    readonly runId: RunId;
    readonly plan: PlanDraft;
  },
): Result<
  { readonly brief: ProposedBrief; readonly proposal: PlanProposal; readonly event: PlanProposed },
  BriefDecided
> {
  if (brief.status !== 'planning' && brief.status !== 'proposed') {
    return err(briefDecided(brief));
  }
  const now = deps.clock.nowEpochMs();
  const { id, number, jobId, runId, plan } = input;
  return ok({
    brief: { ...baseOf(brief), status: 'proposed', latestProposalId: id },
    proposal: {
      id,
      briefId: brief.id,
      projectId: brief.projectId,
      number,
      jobId,
      runId,
      plan,
      proposedAtEpochMs: now,
    },
    event: {
      type: 'PlanProposed',
      version: 1,
      occurredAtEpochMs: now,
      payload: { projectId: brief.projectId, briefId: brief.id, proposalId: id, jobId, runId },
    },
  });
}

/** Checks a person's decision names the brief's latest proposal, while the brief is open. */
function checkDecision(
  brief: Brief,
  proposal: PlanProposal,
): Result<ProposedBrief, BriefDecided | ProposalSuperseded> {
  if (proposal.briefId !== brief.id) {
    throw new Error('A decision on a brief names a proposal of another brief.');
  }
  if (brief.status === 'planning') {
    throw new Error('A brief that is still planning has a proposal.');
  }
  if (brief.status !== 'proposed') {
    return err(briefDecided(brief));
  }
  if (brief.latestProposalId !== proposal.id) {
    return err({
      code: 'ProposalSuperseded',
      message: `The planner proposed again after proposal ${String(proposal.number)}. Look at the latest plan before deciding.`,
    });
  }
  return ok(brief);
}

/** Everything approving a plan decided, in the order it is recorded. */
export interface PlanApproval {
  readonly brief: ApprovedBrief;
  /** The plan's tickets, Ready, in the order of the plan. */
  readonly tickets: readonly ReadyTicket[];
  /** Each draft's key, mapped to the ticket made from it. */
  readonly ticketIds: ReadonlyMap<PlanKey, TicketId>;
  /** The project's graph with the plan's edges added. */
  readonly graph: TicketGraph;
  readonly approved: PlanApproved;
  /** Each ticket's creation, then every edge, then each ticket's move to Ready. */
  readonly ticketEvents: readonly (TicketEvent | BlockerAdded)[];
}

/**
 * Approves exactly `proposal`: creates a Draft ticket for each draft, adds the plan's edges to the
 * project's `graph`, and marks every ticket Ready. The edges join only the new tickets, which
 * nothing in `graph` waits for yet, so an acyclic plan keeps the graph acyclic (rule 5).
 */
export function approvePlan(
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
  brief: Brief,
  proposal: PlanProposal,
  input: { readonly approvedBy: UserId; readonly graph: TicketGraph },
): Result<PlanApproval, BriefDecided | ProposalSuperseded> {
  const proposed = checkDecision(brief, proposal);
  if (!proposed.ok) {
    return proposed;
  }
  const { projectId } = proposed.value;
  const created = proposal.plan.tickets.map((draft) => {
    const decision = createTicket(deps, {
      projectId,
      createdBy: input.approvedBy,
      title: draft.title,
      description: draft.description,
      lane: draft.lane,
    });
    if (!decision.ok) {
      throw new Error('A draft of a parsed plan does not make a ticket.');
    }
    return { draft, decision: decision.value };
  });
  const ticketIds = new Map(created.map(({ draft, decision }) => [draft.key, decision.ticket.id]));
  const idOf = (key: PlanKey) => {
    const ticketId = ticketIds.get(key);
    if (ticketId === undefined) {
      throw new Error('A parsed plan names a key it has no draft for.');
    }
    return ticketId;
  };
  let graph = input.graph;
  const edges: BlockerAdded[] = [];
  for (const { draft } of created) {
    for (const blockerKey of draft.blockedBy) {
      const added = decideAddBlocker(deps, graph, {
        projectId,
        ticketId: idOf(draft.key),
        blockerId: idOf(blockerKey),
        changedBy: input.approvedBy,
      });
      if (!added.ok) {
        throw new Error('A parsed plan closes a cycle.');
      }
      graph = added.value.graph;
      if (added.value.kind === 'changed') {
        edges.push(added.value.event);
      }
    }
  }
  const readied = created.map(({ decision }) => {
    const ready = markReady(deps, decision.ticket);
    if (!ready.ok) {
      throw new Error('A new ticket is not a draft.');
    }
    return ready.value;
  });
  const now = deps.clock.nowEpochMs();
  const tickets = readied.map(({ ticket }) => ticket);
  return ok({
    brief: {
      ...baseOf(proposed.value),
      status: 'approved',
      proposalId: proposal.id,
      decidedBy: input.approvedBy,
      decidedAtEpochMs: now,
      ticketIds: tickets.map((ticket) => ticket.id),
    },
    tickets,
    ticketIds,
    graph,
    approved: {
      type: 'PlanApproved',
      version: 1,
      occurredAtEpochMs: now,
      payload: {
        projectId,
        briefId: brief.id,
        proposalId: proposal.id,
        approvedBy: input.approvedBy,
        ticketIds: tickets.map((ticket) => ticket.id),
      },
    },
    ticketEvents: [
      ...created.flatMap(({ decision }) => decision.events),
      ...edges,
      ...readied.flatMap(({ events }) => events),
    ],
  });
}

/** Rejects exactly `proposal`, keeping the person's reason on the brief. Final. */
export function rejectPlan(
  deps: { readonly clock: Clock },
  brief: Brief,
  proposal: PlanProposal,
  input: { readonly rejectedBy: UserId; readonly reason: PlanRejectionReason },
): Result<
  { readonly brief: RejectedBrief; readonly event: PlanRejected },
  BriefDecided | ProposalSuperseded
> {
  const proposed = checkDecision(brief, proposal);
  if (!proposed.ok) {
    return proposed;
  }
  const now = deps.clock.nowEpochMs();
  return ok({
    brief: {
      ...baseOf(proposed.value),
      status: 'rejected',
      proposalId: proposal.id,
      reason: input.reason,
      decidedBy: input.rejectedBy,
      decidedAtEpochMs: now,
    },
    event: {
      type: 'PlanRejected',
      version: 1,
      occurredAtEpochMs: now,
      payload: {
        projectId: brief.projectId,
        briefId: brief.id,
        proposalId: proposal.id,
        rejectedBy: input.rejectedBy,
      },
    },
  });
}

/**
 * Records that every planner attempt ended without a plan. Only a brief still planning fails; for
 * any other the planner's work is done already, and nothing changes.
 */
export function failPlanning(
  deps: { readonly clock: Clock },
  brief: Brief,
):
  | {
      readonly kind: 'failed';
      readonly brief: PlanningFailedBrief;
      readonly event: BriefPlanningFailed;
    }
  | { readonly kind: 'unchanged' } {
  if (brief.status !== 'planning') {
    return { kind: 'unchanged' };
  }
  const now = deps.clock.nowEpochMs();
  return {
    kind: 'failed',
    brief: { ...baseOf(brief), status: 'planning_failed', failedAtEpochMs: now },
    event: {
      type: 'BriefPlanningFailed',
      version: 1,
      occurredAtEpochMs: now,
      payload: { projectId: brief.projectId, briefId: brief.id },
    },
  };
}
