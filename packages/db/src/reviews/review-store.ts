// Tickets' reviews (ADR 0036), inside a transaction of the organization that owns them. A ticket is
// locked before its reviews, as the use cases do, and every save is a conditional update on a
// review that is still open.
import type { ReviewStore } from '@crewboard/app';
import {
  parseCommitId,
  parseReviewComment,
  parseReviewStage,
  type Review,
  type ReviewDecision,
} from '@crewboard/domain';
import { ProjectId, ReviewId, RunId, UserId, type Result } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import { dateField, nullableDateField, nullableStringField, stringField } from '../rows.ts';
import { ticketColumnsOf, ticketFrom, ticketIdField } from '../tickets/ticket-reader.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';

// Every statement names the organization as well as leaving it to row-level security.

export const reviewColumns =
  'id, project_id, ticket_id, stage, run_id, work_commit, base_commit, opened_at, status, decision, comment, decided_by, decided_at, closed_at';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('A stored review does not parse.');
  }
  return result.value;
}

function present<T>(value: T | null): T {
  if (value === null) {
    throw new Error('A stored review lacks a column its status needs.');
  }
  return value;
}

function decisionFrom(row: unknown): ReviewDecision {
  const decidedBy = parsed(UserId.parse(stringField(row, 'decided_by')));
  const decidedAtEpochMs = dateField(row, 'decided_at').getTime();
  const decision = stringField(row, 'decision');
  switch (decision) {
    case 'approved':
      return { kind: decision, decidedBy, decidedAtEpochMs };
    case 'changes_requested':
      return {
        kind: decision,
        comment: parsed(parseReviewComment(stringField(row, 'comment'))),
        decidedBy,
        decidedAtEpochMs,
      };
    default:
      throw new Error('A stored review has an unknown decision.');
  }
}

/** A review's state follows from its status; the table's checks keep the other columns whole. */
export function reviewFrom(row: unknown): Review {
  const runId = nullableStringField(row, 'run_id');
  const base = {
    id: parsed(ReviewId.parse(stringField(row, 'id'))),
    projectId: parsed(ProjectId.parse(stringField(row, 'project_id'))),
    ticketId: ticketIdField(row, 'ticket_id'),
    stage: parsed(parseReviewStage(stringField(row, 'stage'))),
    runId: runId === null ? null : parsed(RunId.parse(runId)),
    commit: parsed(parseCommitId(stringField(row, 'work_commit'))),
    baseCommit: parsed(parseCommitId(stringField(row, 'base_commit'))),
    openedAtEpochMs: dateField(row, 'opened_at').getTime(),
  };
  const status = stringField(row, 'status');
  switch (status) {
    case 'open':
      return { ...base, status };
    case 'decided':
      return { ...base, status, decision: decisionFrom(row) };
    case 'closed':
      return {
        ...base,
        status,
        closedAtEpochMs: present(nullableDateField(row, 'closed_at')).getTime(),
      };
    default:
      throw new Error('A stored review has an unknown status.');
  }
}

/** The Postgres `ReviewStore`, inside `transaction`. */
export function reviewStoreIn(transaction: OrgTransaction, eventStore: EventStore): ReviewStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;

  const append = async (
    type: string,
    review: Review,
    extra: { readonly [key: string]: JsonValue },
    traceId: string,
    decidedBy?: UserId,
  ) => {
    const appended = await eventStore.append(transaction, {
      type,
      version: 1,
      actor:
        decidedBy === undefined
          ? { kind: 'system', component: 'pipeline' }
          : { kind: 'user', userId: decidedBy },
      traceId,
      payload: {
        ...{ org_id: orgId, project_id: review.projectId, ticket_id: review.ticketId },
        review_id: review.id,
        ...extra,
      },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
    return appended.value;
  };
  const oneReview = async (where: string, values: readonly unknown[]) => {
    const found = await runner.query(
      `SELECT ${reviewColumns} FROM ticket_reviews WHERE org_id = $1 AND ${where} FOR UPDATE`,
      [orgId, ...values],
    );
    const [row] = found.rows;
    return row === undefined ? undefined : reviewFrom(row);
  };
  /** Ends a review that is still open; throws if it is not, since its ticket is locked. */
  const endOpen = async (sets: string, values: readonly unknown[], id: ReviewId) => {
    const updated = await runner.query(
      `UPDATE ticket_reviews SET ${sets} WHERE org_id = $1 AND id = $2 AND status = 'open'
       RETURNING id`,
      [orgId, id, ...values],
    );
    if (updated.rows.length !== 1) {
      throw new Error('No open review matched the conditional update of a review locked for it.');
    }
  };

  return {
    lockTicket: async (projectId, ticketId) => {
      const found = await runner.query(
        `SELECT ${ticketColumnsOf('tickets')} FROM tickets
         WHERE org_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
        [orgId, projectId, ticketId],
      );
      const [row] = found.rows;
      return row === undefined ? undefined : ticketFrom(row);
    },

    lockReview: (id) => oneReview('id = $2', [id]),

    lockOpenReview: async (ticketId) => {
      const review = await oneReview(`ticket_id = $2 AND status = 'open'`, [ticketId]);
      if (review !== undefined && review.status !== 'open') {
        throw new Error('A query for an open review returned one that has ended.');
      }
      return review;
    },

    insertReview: async (review, event, traceId) => {
      await runner.query(
        `INSERT INTO ticket_reviews (
           org_id, id, project_id, ticket_id, stage, run_id, work_commit, base_commit, opened_at,
           status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open')`,
        [
          ...[orgId, review.id, review.projectId, review.ticketId, review.stage, review.runId],
          ...[review.commit, review.baseCommit, new Date(review.openedAtEpochMs)],
        ],
      );
      await append(
        'ticket.review_opened',
        review,
        { run_id: event.payload.runId, commit: event.payload.commit },
        traceId,
      );
    },

    saveDecision: async (review, event, traceId) => {
      const { decision } = review;
      await endOpen(
        `status = 'decided', decision = $3, comment = $4, decided_by = $5, decided_at = $6`,
        [
          decision.kind,
          decision.kind === 'changes_requested' ? decision.comment : null,
          decision.decidedBy,
          new Date(decision.decidedAtEpochMs),
        ],
        review.id,
      );
      const appended = await append(
        'ticket.review_decided',
        review,
        {
          commit: event.payload.commit,
          decision: event.payload.decision,
          decided_by: event.payload.decidedBy,
        },
        traceId,
        decision.decidedBy,
      );
      return { eventSeq: appended.seq };
    },

    saveClosedReview: async (review, _event, traceId) => {
      await endOpen(
        `status = 'closed', closed_at = $3`,
        [new Date(review.closedAtEpochMs)],
        review.id,
      );
      await append('ticket.review_closed', review, {}, traceId);
    },

    latestEventSeq: () => eventStore.lastSeq(transaction),
  };
}
