// Reads a ticket's reviews for the review screen (ADR 0036). Each call is one read-only REPEATABLE
// READ transaction, so the review, the runs beside it and the event log position agree (ADR 0024).
import {
  projectNotFound,
  reviewNotFound,
  ticketNotFound,
  type ReviewedRun,
  type ReviewReader,
} from '@crewboard/app';
import type { Review } from '@crewboard/domain';
import { err, ok, type CancellationSignal, type OrgId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { nullableStringField } from '../rows.ts';
import { stageJobColumns, stageJobFrom } from '../stage-jobs/stage-job-rows.ts';
import { oneTicketSql } from '../tickets/ticket-reader.ts';
import { ticketKeyFrom } from '../tickets/ticket-refs.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { reviewColumns, reviewFrom } from './review-store.ts';

const jobColumns = stageJobColumns
  .split(', ')
  .map((column) => `j.${column}`)
  .join(', ');

/** The summary each job's agent gave last, beside the job. */
const withSummary = `LEFT JOIN LATERAL (
  SELECT r.summary FROM stage_job_review_requests AS r
  WHERE r.org_id = j.org_id AND r.job_id = j.id
  ORDER BY r.fencing_token DESC LIMIT 1
) AS s ON true`;

/** The last successful job of the ticket whose change is commit $3. */
const authorSql = `SELECT ${jobColumns}, s.summary FROM stage_jobs AS j ${withSummary}
WHERE j.org_id = $1 AND j.ticket_id = $2 AND j.status = 'completed' AND j.outcome = 'succeeded'
  AND j.result -> 'change' ->> 'commit' = $3
ORDER BY j.queued_at DESC, j.id DESC LIMIT 1`;

/** The ticket's finished jobs that started from commit $3: the checks of that work. */
const checksSql = `SELECT ${jobColumns}, s.summary FROM stage_jobs AS j ${withSummary}
WHERE j.org_id = $1 AND j.ticket_id = $2 AND j.status = 'completed' AND j.base_commit = $3
ORDER BY j.queued_at, j.id`;

function reviewedRunFrom(row: unknown): ReviewedRun {
  const job = stageJobFrom(row);
  const test = job.status === 'completed' && job.result !== null ? job.result.test : null;
  return {
    jobId: job.id,
    runId: job.runId,
    stage: job.stage,
    test,
    summary: nullableStringField(row, 'summary'),
  };
}

/** The Postgres `ReviewReader`. */
export function createReviewReader(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): ReviewReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const inSnapshot = <T>(
    orgId: OrgId,
    signal: CancellationSignal,
    work: (transaction: OrgTransaction) => Promise<T>,
  ): Promise<T> =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(deps.pool, orgId, work, {
        signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
        access: 'snapshot',
      }),
    );
  /** The ticket's key, or which of the project and the ticket does not exist. */
  const ticketCheck = async (transaction: OrgTransaction, projectId: string, ticketId: string) => {
    const found = await queryRunnerOf(transaction).query(oneTicketSql, [
      transaction.orgId,
      projectId,
      ticketId,
    ]);
    const [row] = found.rows;
    if (row === undefined) {
      return err(projectNotFound);
    }
    return nullableStringField(row, 'id') === null ? err(ticketNotFound) : ok(ticketKeyFrom(row));
  };
  const oneReview = async (
    transaction: OrgTransaction,
    where: string,
    values: readonly unknown[],
  ): Promise<Review | undefined> => {
    const found = await queryRunnerOf(transaction).query(
      `SELECT ${reviewColumns} FROM ticket_reviews WHERE org_id = $1 AND ticket_id = $2 AND ${where}`,
      [transaction.orgId, ...values],
    );
    const [row] = found.rows;
    return row === undefined ? undefined : reviewFrom(row);
  };

  return {
    latest: (orgId, projectId, ticketId, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        // The snapshot starts here, so the seq and everything read after it agree exactly.
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        const checked = await ticketCheck(transaction, projectId, ticketId);
        if (!checked.ok) {
          return checked;
        }
        const review = await oneReview(
          transaction,
          'true ORDER BY opened_at DESC, id DESC LIMIT 1',
          [ticketId],
        );
        if (review === undefined) {
          return err(reviewNotFound);
        }
        const values = [orgId, ticketId, review.commit];
        const author = review.runId === null ? [] : (await runner.query(authorSql, values)).rows;
        const checks = (await runner.query(checksSql, values)).rows;
        const [authorRow] = author;
        return ok({
          review,
          ticketKey: checked.value,
          author: authorRow === undefined ? null : reviewedRunFrom(authorRow),
          checks: checks.map(reviewedRunFrom),
          eventSeq,
        });
      }),

    find: (orgId, projectId, ticketId, reviewId, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const checked = await ticketCheck(transaction, projectId, ticketId);
        if (!checked.ok) {
          return checked;
        }
        const review = await oneReview(transaction, 'id = $3', [ticketId, reviewId]);
        return review === undefined ? err(reviewNotFound) : ok(review);
      }),
  };
}
