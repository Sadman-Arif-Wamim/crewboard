// Merging a ticket's approved work (ADR 0035). The repository's lock, the ticket's lock, the merge in
// git and its record share one transaction, so merges into one repository run one after another in
// every process, and a run whose ticket has moved on is refused before git runs. Git cannot join the
// transaction: a merge that reached `main` and whose transaction then failed is found there by the
// next attempt, which only records it.
import {
  approve,
  returnForConflict,
  TicketStatus,
  type CommitId,
  type Ticket,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type OrgId,
  type Result,
  type RunId,
  type UserId,
} from '@crewboard/kernel';
import { ticketNotFound, type TicketNotFound } from '../tickets/ports.ts';
import { inUseCaseSpan } from '../tracing.ts';
import type {
  ApprovedCommit,
  MainBranch,
  MergeOutcome,
  MergeStore,
  MergeWork,
  RunSuperseded,
} from './merge-ports.ts';
import {
  blockLockedTicket,
  isAt,
  moveToReview,
  positionOf,
  ticketMoved,
  type BlockFailure,
  type MoveFailure,
  type PipelineDeps,
  type PipelineTicket,
  type TicketPosition,
} from './move-ticket.ts';
import type { TicketMoved } from './ports.ts';
import { startAttempt, type AttemptInput, type StartedAttempt } from './stage-attempts.ts';

export interface MergeDeps extends PipelineDeps {
  readonly merges: MergeStore;
  readonly main: MainBranch;
}

export interface MergeTicketInput extends PipelineTicket {
  readonly orgId: OrgId;
  /** Where the pipeline left the ticket. */
  readonly from: TicketPosition;
  /** The commit the person approved. Only this one is ever merged. */
  readonly approved: ApprovedCommit;
  readonly approvedBy: UserId;
}

/** What a merge came to for its ticket. */
export type MergeReport =
  /** Another merge into the repository is running; nothing was read or changed. */
  | { readonly kind: 'busy' }
  | { readonly kind: 'merged'; readonly mergeCommit: CommitId }
  /** Nothing changed on `main`, and the ticket is in a new build run. */
  | {
      readonly kind: 'conflicted';
      readonly at: TicketPosition;
      readonly mainCommit: CommitId;
    };

export type MergeFailure = MoveFailure | RunSuperseded;

const runSuperseded: RunSuperseded = {
  code: 'RunSuperseded',
  message: 'The ticket has newer work than the run asking to merge.',
};

/** A ticket locked with its repository, and the merge its run already had, if any. */
type LockedMerge =
  | { readonly kind: 'decided'; readonly report: MergeReport }
  | { readonly kind: 'undecided'; readonly ticket: Ticket; readonly work: MergeWork };

/**
 * Locks the repository, then the ticket, and settles what can be settled without git: a merge
 * already decided is answered again, and a run that is not the ticket's latest work is refused.
 */
async function lockMerge(
  deps: MergeDeps,
  input: MergeTicketInput,
): Promise<Result<LockedMerge, TicketNotFound | TicketMoved | RunSuperseded>> {
  const { approved, orgId, projectId, ticketId } = input;
  if (!(await deps.merges.tryLockRepository(projectId))) {
    return ok({ kind: 'decided', report: { kind: 'busy' } });
  }
  const ticket = await deps.store.lockTicket(projectId, ticketId);
  if (ticket === undefined) {
    return err(ticketNotFound);
  }
  const before = await deps.merges.findMerge(approved.runId);
  if (before !== undefined) {
    if (before.ticketId !== ticketId || before.commit !== approved.commit) {
      return err(runSuperseded);
    }
    if (before.outcome.kind === 'merged') {
      const { mergeCommit } = before.outcome;
      return ok({ kind: 'decided', report: { kind: 'merged', mergeCommit } });
    }
    if (ticket.status !== TicketStatus.InProgress) {
      return err(ticketMoved(ticket));
    }
    const { mainCommit } = before.outcome;
    return ok({
      kind: 'decided',
      report: { kind: 'conflicted', at: positionOf(ticket), mainCommit },
    });
  }
  if (!isAt(ticket, input.from)) {
    return err(ticketMoved(ticket));
  }
  const latest = await deps.merges.latestChange(ticketId);
  if (latest?.runId !== approved.runId || latest.commit !== approved.commit) {
    return err(runSuperseded);
  }
  return ok({
    kind: 'undecided',
    ticket,
    work: {
      ...{ orgId, projectId, ticketId, runId: approved.runId, commit: approved.commit },
      ticketName: { key: ticket.key, title: ticket.title },
    },
  });
}

/** Records the outcome and moves the ticket, in review, with it: to Done, or back to build. */
async function settle(
  deps: MergeDeps,
  input: MergeTicketInput,
  ticket: Ticket,
  outcome: MergeOutcome,
): Promise<Result<MergeReport, MoveFailure>> {
  const decision =
    outcome.kind === 'merged'
      ? approve(deps, ticket, { reviewerId: input.approvedBy })
      : returnForConflict(deps, ticket);
  if (!decision.ok) {
    return decision;
  }
  const { projectId, ticketId, approved, traceId } = input;
  const decidedAtEpochMs = deps.clock.nowEpochMs();
  await deps.merges.recordMerge(
    { ...approved, projectId, ticketId, outcome, decidedAtEpochMs },
    traceId,
  );
  await deps.store.saveTicket(decision.value, ticket.status, traceId);
  return ok(
    outcome.kind === 'merged'
      ? { kind: 'merged', mergeCommit: outcome.mergeCommit }
      : {
          kind: 'conflicted',
          at: positionOf(decision.value.ticket),
          mainCommit: outcome.mainCommit,
        },
  );
}

/**
 * Merges the commit a person approved into the project's `main` and finishes the ticket, or sends
 * the ticket back to build when the commit conflicts. Safe to repeat: each run is merged once, and
 * a repeat answers what the first attempt decided.
 */
export function mergeTicket(
  deps: MergeDeps,
  input: MergeTicketInput,
  signal: CancellationSignal,
): Promise<Result<MergeReport, MergeFailure>> {
  return inUseCaseSpan(deps.tracer, 'mergeTicket', async () => {
    const locked = await lockMerge(deps, input);
    if (!locked.ok) {
      return locked;
    }
    if (locked.value.kind === 'decided') {
      return ok(locked.value.report);
    }
    // Before git runs, so no transition can be refused once `main` has moved.
    const review = await moveToReview(deps, locked.value.ticket, input.traceId);
    if (!review.ok) {
      return review;
    }
    return settle(deps, input, review.value, await deps.main.merge(locked.value.work, signal));
  });
}

/**
 * Ends a merge whose attempts are used up. An attempt may have moved `main` and then failed to
 * record it, so `main` is looked at first: work that is on it is recorded and the ticket finished.
 * Only otherwise is the ticket blocked, for `reason`. Safe to repeat.
 */
export function giveUpMerge(
  deps: MergeDeps,
  input: MergeTicketInput & { readonly reason: string },
  signal: CancellationSignal,
): Promise<Result<MergeReport | { readonly kind: 'blocked' }, MergeFailure | BlockFailure>> {
  return inUseCaseSpan(deps.tracer, 'giveUpMerge', async () => {
    const locked = await lockMerge(deps, input);
    if (!locked.ok) {
      // A repeat finds the ticket blocked already.
      const now = await deps.store.lockTicket(input.projectId, input.ticketId);
      return now?.status === TicketStatus.Blocked ? ok({ kind: 'blocked' }) : locked;
    }
    if (locked.value.kind === 'decided') {
      return ok(locked.value.report);
    }
    const { ticket, work } = locked.value;
    const mergeCommit = await deps.main.findMerge(work, signal);
    if (mergeCommit === undefined) {
      const blocked = await blockLockedTicket(deps, ticket, input);
      return blocked.ok ? ok({ kind: 'blocked' }) : blocked;
    }
    const review = await moveToReview(deps, ticket, input.traceId);
    return review.ok ? settle(deps, input, review.value, { kind: 'merged', mergeCommit }) : review;
  });
}

/**
 * Queues a job for a build that follows a conflict, as `startStageAttempt` does for any other, and
 * gives its agent what conflicted.
 */
export function startAttemptAfterConflict(
  deps: PipelineDeps & { readonly merges: Pick<MergeStore, 'findMerge'> },
  input: AttemptInput & { readonly conflictedRun: RunId },
): Promise<Result<StartedAttempt, TicketNotFound | TicketMoved>> {
  return inUseCaseSpan(deps.tracer, 'startAttemptAfterConflict', () =>
    startAttempt(deps, input, async () => {
      const merge = await deps.merges.findMerge(input.conflictedRun);
      return merge?.outcome.kind === 'conflicted' ? merge.outcome.summary : null;
    }),
  );
}
