import type { PipelineStore, StageAttempt } from '@crewboard/app';
import {
  TicketStatus,
  type OpenStageJob,
  type StageJob,
  type Ticket,
  type TicketEvent,
} from '@crewboard/domain';
import { assertNever, type StageJobId } from '@crewboard/kernel';
import type { EventActor, EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import { reviewStoreIn } from '../reviews/review-store.ts';
import { bytesField } from '../rows.ts';
import {
  stageAttemptPayloadJson,
  stageJobColumns,
  stageJobFrom,
} from '../stage-jobs/stage-job-rows.ts';
import { stageJobStoreIn } from '../stage-jobs/stage-job-store.ts';
import { ticketColumns, ticketFrom, ticketIdField } from '../tickets/ticket-reader.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';

// Every statement names the organization as well as leaving it to row-level security.

/** The pipeline acts on its own, except where a person's approval is what is recorded. */
const pipelineActor: EventActor = { kind: 'system', component: 'pipeline' };

/** The columns of a ticket's state, beside its status: when it got it, and what it carries. */
function stateValues(ticket: Ticket): readonly unknown[] {
  const at = (epochMs: number) => new Date(epochMs);
  switch (ticket.status) {
    case TicketStatus.Draft:
      return [null, null, null, null];
    case TicketStatus.Ready:
      return [at(ticket.readyAtEpochMs), null, null, null];
    case TicketStatus.InProgress:
      return [at(ticket.startedAtEpochMs), ticket.runId, null, null];
    case TicketStatus.InQa:
      return [at(ticket.qaStartedAtEpochMs), ticket.runId, null, null];
    case TicketStatus.InReview:
      return [at(ticket.reviewRequestedAtEpochMs), null, null, null];
    case TicketStatus.Done:
      return [at(ticket.doneAtEpochMs), null, ticket.approvedBy, null];
    case TicketStatus.Blocked:
      return [at(ticket.blockedAtEpochMs), null, null, ticket.reason];
    default:
      return assertNever(ticket);
  }
}

/** A ticket event's stored type, its payload beside the ticket's IDs, and who caused it. */
function storedEvent(event: TicketEvent): {
  readonly type: string;
  readonly extra?: { readonly [key: string]: JsonValue };
  readonly actor?: EventActor;
} {
  switch (event.type) {
    case 'TicketCreated':
      throw new Error('A pipeline does not create tickets.');
    case 'TicketMarkedReady':
      return { type: 'ticket.marked_ready' };
    case 'TicketStarted':
      return { type: 'ticket.started', extra: { run_id: event.payload.runId } };
    case 'TicketSubmittedForQa':
      return { type: 'ticket.submitted_for_qa', extra: { run_id: event.payload.runId } };
    case 'TicketPassedQa':
      return { type: 'ticket.passed_qa' };
    case 'TicketFailedQa':
      return { type: 'ticket.failed_qa', extra: { run_id: event.payload.runId } };
    case 'TicketSubmittedForReview':
      return { type: 'ticket.submitted_for_review' };
    case 'TicketWorkResumed':
      return { type: 'ticket.work_resumed', extra: { run_id: event.payload.runId } };
    case 'TicketApproved':
      return {
        type: 'ticket.approved',
        extra: { approved_by: event.payload.reviewerId },
        actor: { kind: 'user', userId: event.payload.reviewerId },
      };
    case 'TicketDone':
      return { type: 'ticket.done' };
    case 'TicketMergeConflicted':
      return { type: 'ticket.merge_conflicted', extra: { run_id: event.payload.runId } };
    case 'TicketChangesRequested':
      return { type: 'ticket.changes_requested', extra: { run_id: event.payload.runId } };
    case 'TicketBlocked':
      return { type: 'ticket.blocked', extra: { from: event.payload.from } };
    case 'TicketUnblocked':
      return { type: 'ticket.unblocked' };
    default:
      return assertNever(event);
  }
}

function openJobFrom(row: unknown): OpenStageJob {
  const job = stageJobFrom(row);
  if (job.status !== 'queued' && job.status !== 'leased') {
    throw new Error('A query for open stage jobs returned one that has ended.');
  }
  return job;
}

/** The job with the token of the attempt waiting for it; undefined if the organization has none. */
export async function readStageAttempt(
  transaction: OrgTransaction,
  jobId: string,
): Promise<StageAttempt | undefined> {
  const found = await queryRunnerOf(transaction).query(
    `SELECT ${stageJobColumns}, coalesce(task_token, ''::bytea) AS task_token FROM stage_jobs
     WHERE org_id = $1 AND id = $2`,
    [transaction.orgId, jobId],
  );
  const [row] = found.rows;
  if (row === undefined) {
    return undefined;
  }
  const taskToken = bytesField(row, 'task_token');
  return { job: stageJobFrom(row), taskToken: taskToken.length === 0 ? null : taskToken };
}

/** The Postgres `PipelineStore`, inside `transaction`. */
export function pipelineStoreIn(
  transaction: OrgTransaction,
  eventStore: EventStore,
): PipelineStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  const jobs = stageJobStoreIn(transaction, eventStore);

  const append = async (
    type: string,
    payload: JsonValue,
    traceId: string,
    actor: EventActor = pipelineActor,
  ) => {
    const appended = await eventStore.append(transaction, {
      ...{ type, version: 1, actor, traceId, payload },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
  };
  const oneJob = async (
    where: string,
    values: readonly unknown[],
  ): Promise<StageJob | undefined> => {
    const found = await runner.query(
      `SELECT ${stageJobColumns} FROM stage_jobs WHERE org_id = $1 AND ${where}`,
      [orgId, ...values],
    );
    const [row] = found.rows;
    return row === undefined ? undefined : stageJobFrom(row);
  };

  return {
    // A pipeline opens and closes its ticket's reviews in the same transaction as its moves.
    ...reviewStoreIn(transaction, eventStore),
    lockTicket: async (projectId, ticketId) => {
      const found = await runner.query(
        `SELECT ${ticketColumns} FROM tickets
         WHERE org_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
        [orgId, projectId, ticketId],
      );
      const [row] = found.rows;
      return row === undefined ? undefined : ticketFrom(row);
    },

    unfinishedBlockerIds: async (ticket) => {
      const found = await runner.query(
        `SELECT b.blocker_id FROM ticket_blockers AS b
         JOIN tickets AS t ON t.org_id = b.org_id AND t.id = b.blocker_id
         WHERE b.org_id = $1 AND b.project_id = $2 AND b.ticket_id = $3 AND t.status <> 'Done'
         ORDER BY b.blocker_id`,
        [orgId, ticket.projectId, ticket.id],
      );
      return found.rows.map((row) => ticketIdField(row, 'blocker_id'));
    },

    saveTicket: async ({ ticket, events }, from, traceId) => {
      const updated = await runner.query(
        `UPDATE tickets SET status = $4, status_since = $5, run_id = $6, approved_by = $7,
           block_reason = $8
         WHERE org_id = $1 AND id = $2 AND status = $3 RETURNING id`,
        [orgId, ticket.id, from, ticket.status, ...stateValues(ticket)],
      );
      if (updated.rows.length !== 1) {
        throw new Error('No ticket matched the conditional update of a ticket locked for it.');
      }
      for (const event of events) {
        const { type, extra, actor } = storedEvent(event);
        await append(
          type,
          { org_id: orgId, project_id: ticket.projectId, ticket_id: ticket.id, ...extra },
          traceId,
          actor,
        );
      }
    },

    lockLatestJob: (runId, stage) =>
      oneJob('run_id = $2 AND stage = $3 ORDER BY attempt DESC LIMIT 1 FOR UPDATE', [runId, stage]),

    lockOpenJobs: async (ticketId) => {
      const found = await runner.query(
        `SELECT ${stageJobColumns} FROM stage_jobs
         WHERE org_id = $1 AND ticket_id = $2 AND status IN ('queued', 'leased')
         ORDER BY id FOR UPDATE`,
        [orgId, ticketId],
      );
      return found.rows.map(openJobFrom);
    },

    findJob: (id: StageJobId) => oneJob('id = $2', [id]),

    queueJob: async (job, event, attachments, traceId) => {
      await runner.query(
        `INSERT INTO stage_jobs (
           id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, base_run_id,
           queued_at, status, fencing_token, notes, task_token
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $12, $13)`,
        [
          ...[job.id, orgId, job.projectId, job.ticketId, job.runId, job.stage, job.attempt],
          ...[job.baseCommit, job.baseRunId, new Date(job.queuedAtEpochMs)],
          ...[job.lease.fencingToken, attachments.notes, Buffer.from(attachments.taskToken)],
        ],
      );
      await append('stage_job.queued', stageAttemptPayloadJson(event.payload), traceId);
    },

    saveAbandoned: (job, event, traceId) => jobs.saveAbandoned(job, event, traceId),
  };
}
