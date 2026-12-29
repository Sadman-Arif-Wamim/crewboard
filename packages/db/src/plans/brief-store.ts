import type { BriefStore, PlannerStore } from '@crewboard/app';
import {
  planDraftJson,
  type Brief,
  type BriefEvent,
  type BlockerAdded,
  type TicketEvent,
} from '@crewboard/domain';
import { err, ok, type TicketId } from '@crewboard/kernel';
import { projectNotFound } from '@crewboard/app';
import type { EventActor, EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import { pipelineStoreIn } from '../pipelines/pipeline-store.ts';
import { projectEdgesSql } from '../tickets/blocker-store.ts';
import { ticketIdField } from '../tickets/ticket-reader.ts';
import { ticketKeysOf } from '../tickets/ticket-refs.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import {
  briefColumns,
  briefsFrom,
  briefStateValues,
  proposalColumns,
  proposalFrom,
} from './brief-rows.ts';

// Every statement names the organization as well as leaving it to row-level security.

const repositoryReadySql = `SELECT r.project_id IS NOT NULL AS ready
FROM projects AS p
LEFT JOIN project_repositories AS r ON r.org_id = p.org_id AND r.project_id = p.id
WHERE p.org_id = $1 AND p.id = $2`;

const insertBriefSql = `INSERT INTO briefs
  (org_id, id, project_id, title, body, submitted_by, submitted_at, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, 'planning')`;

const lockProjectSql = 'SELECT id FROM projects WHERE org_id = $1 AND id = $2 FOR UPDATE';

const lockBriefSql = `SELECT ${briefColumns} FROM briefs WHERE org_id = $1 AND id = $2 FOR UPDATE`;

/** Moves a brief on from the status it was locked with; the save throws if nothing matches. */
const saveBriefSql = `UPDATE briefs
SET status = $4, proposal_id = $5, decided_by = $6, decided_at = $7, reject_reason = $8,
  failed_at = $9
WHERE org_id = $1 AND id = $2 AND status = $3
RETURNING id`;

const insertProposalSql = `INSERT INTO plan_proposals
  (org_id, id, brief_id, project_id, number, job_id, run_id, plan, proposed_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;

const insertTicketSql = `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
VALUES ($2, $1, $3, $4, $5, $6, $7)`;

const readyTicketSql = `UPDATE tickets SET status = 'Ready', status_since = $3
WHERE org_id = $1 AND id = $2 AND status = 'Draft' RETURNING id`;

const insertEdgeSql = `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
VALUES ($1, $2, $3, $4, $5)`;

/** The statuses a brief moves on from, by the status it moves to. */
const previousStatuses: Readonly<Record<Brief['status'], readonly Brief['status'][]>> = {
  planning: [],
  proposed: ['planning', 'proposed'],
  approved: ['proposed'],
  rejected: ['proposed'],
  planning_failed: ['planning'],
};

/**
 * The Postgres `BriefStore`, inside `transaction`: the write route's transaction, which also
 * stores the request's idempotency record, or the planning workflow's.
 */
export function briefStoreIn(transaction: OrgTransaction, eventStore: EventStore): BriefStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;

  const append = async (
    type: string,
    payload: { readonly [key: string]: JsonValue },
    actor: EventActor,
    traceId: string,
  ): Promise<number> => {
    const appended = await eventStore.append(transaction, {
      ...{ type, version: 1, actor, traceId },
      payload: { org_id: orgId, ...payload },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
    return appended.value.seq;
  };
  const appendBriefEvent = (
    type: string,
    event: BriefEvent,
    extra: { readonly [key: string]: JsonValue },
    actor: EventActor,
    traceId: string,
  ) =>
    append(
      type,
      { project_id: event.payload.projectId, brief_id: event.payload.briefId, ...extra },
      actor,
      traceId,
    );
  const save = async (brief: Brief) => {
    // A brief has one status before a save; try each it may have come from, under the lock.
    for (const from of previousStatuses[brief.status]) {
      const updated = await runner.query(saveBriefSql, [
        ...[orgId, brief.id, from],
        ...briefStateValues(brief),
      ]);
      if (updated.rows.length === 1) {
        return;
      }
    }
    throw new Error('No brief matched the conditional update of a brief locked for it.');
  };
  const appendTicketEvent = (
    event: TicketEvent | BlockerAdded,
    projectId: string,
    actor: EventActor,
    traceId: string,
  ) => {
    if (event.type === 'TicketCreated') {
      return append(
        'ticket.created',
        {
          project_id: projectId,
          ticket_id: event.payload.ticketId,
          created_by: event.payload.createdBy,
        },
        actor,
        traceId,
      );
    }
    if (event.type === 'BlockerAdded') {
      return append(
        'ticket.blocker_added',
        {
          project_id: projectId,
          ticket_id: event.payload.ticketId,
          blocker_id: event.payload.blockerId,
          changed_by: event.payload.changedBy,
        },
        actor,
        traceId,
      );
    }
    if (event.type === 'TicketMarkedReady') {
      return append(
        'ticket.marked_ready',
        { project_id: projectId, ticket_id: event.payload.ticketId },
        actor,
        traceId,
      );
    }
    throw new Error(`An approval does not record ${event.type}.`);
  };

  return {
    repositoryReady: async (projectId) => {
      const [row] = (await runner.query(repositoryReadySql, [orgId, projectId])).rows;
      return row === undefined ? undefined : Boolean((row as { ready: unknown }).ready);
    },

    insertBrief: async (brief, event, traceId) => {
      await runner.query(insertBriefSql, [
        ...[orgId, brief.id, brief.projectId, brief.title, brief.text],
        ...[brief.submittedBy, new Date(brief.submittedAtEpochMs)],
      ]);
      const actor: EventActor = { kind: 'user', userId: brief.submittedBy };
      const extra = { submitted_by: event.payload.submittedBy };
      return { eventSeq: await appendBriefEvent('brief.submitted', event, extra, actor, traceId) };
    },

    lockProject: async (projectId) => {
      if ((await runner.query(lockProjectSql, [orgId, projectId])).rows.length === 0) {
        return err(projectNotFound);
      }
      const edges = new Map<TicketId, Set<TicketId>>();
      for (const row of (await runner.query(projectEdgesSql, [orgId, projectId])).rows) {
        const ticketId = ticketIdField(row, 'ticket_id');
        const blockers = edges.get(ticketId) ?? new Set<TicketId>();
        blockers.add(ticketIdField(row, 'blocker_id'));
        edges.set(ticketId, blockers);
      }
      return ok(edges);
    },

    lockBrief: async (briefId) => {
      const found = await runner.query(lockBriefSql, [orgId, briefId]);
      const [brief] = await briefsFrom(runner, orgId, found.rows);
      return brief;
    },

    findProposal: async (briefId, proposalId) => {
      const [row] = (
        await runner.query(
          `SELECT ${proposalColumns} FROM plan_proposals WHERE org_id = $1 AND brief_id = $2 AND id = $3`,
          [orgId, briefId, proposalId],
        )
      ).rows;
      return row === undefined ? undefined : proposalFrom(row);
    },

    countProposals: async (briefId) => {
      const [row] = (
        await runner.query(
          'SELECT count(*)::integer AS count FROM plan_proposals WHERE org_id = $1 AND brief_id = $2',
          [orgId, briefId],
        )
      ).rows;
      return Number((row as { count: unknown } | undefined)?.count ?? 0);
    },

    saveProposal: async (brief, proposal, event, traceId) => {
      await runner.query(insertProposalSql, [
        ...[orgId, proposal.id, proposal.briefId, proposal.projectId, proposal.number],
        ...[proposal.jobId, proposal.runId, JSON.stringify(planDraftJson(proposal.plan))],
        new Date(proposal.proposedAtEpochMs),
      ]);
      await save(brief);
      const extra = {
        proposal_id: event.payload.proposalId,
        run_id: event.payload.runId,
        job_id: event.payload.jobId,
      };
      const actor: EventActor = { kind: 'agent', runId: proposal.runId };
      await appendBriefEvent('plan.proposed', event, extra, actor, traceId);
    },

    saveApproval: async (approval, traceId) => {
      const { brief, tickets, approved } = approval;
      await save(brief);
      const actor: EventActor = { kind: 'user', userId: brief.decidedBy };
      const eventSeq = await appendBriefEvent(
        'plan.approved',
        approved,
        {
          proposal_id: approved.payload.proposalId,
          approved_by: approved.payload.approvedBy,
          ticket_ids: [...approved.payload.ticketIds],
        },
        actor,
        traceId,
      );
      // Inserted as drafts and then made Ready, the one way the status trigger lets a ticket in. One
      // by one in the plan's order, which is the order the number trigger numbers them in. It locks
      // the project's row, which this transaction holds already (ADR 0057).
      for (const ticket of tickets) {
        await runner.query(insertTicketSql, [
          ...[orgId, ticket.id, ticket.projectId, ticket.title, ticket.description],
          ...[ticket.lane, new Date(ticket.createdAtEpochMs)],
        ]);
      }
      const ticketIds = new Set(tickets.map((ticket) => ticket.id));
      for (const [ticketId, blockers] of approval.graph) {
        if (!ticketIds.has(ticketId)) {
          continue;
        }
        for (const blockerId of blockers) {
          await runner.query(insertEdgeSql, [
            ...[orgId, brief.projectId, ticketId, blockerId],
            new Date(brief.decidedAtEpochMs),
          ]);
        }
      }
      for (const ticket of tickets) {
        const updated = await runner.query(readyTicketSql, [
          ...[orgId, ticket.id, new Date(ticket.readyAtEpochMs)],
        ]);
        if (updated.rows.length !== 1) {
          throw new Error('A ticket the approval inserted was not a draft.');
        }
      }
      let last = eventSeq;
      for (const event of approval.ticketEvents) {
        last = await appendTicketEvent(event, brief.projectId, actor, traceId);
      }
      return { eventSeq: last };
    },

    saveRejection: async (brief, event, traceId) => {
      await save(brief);
      const actor: EventActor = { kind: 'user', userId: brief.decidedBy };
      const extra = {
        proposal_id: event.payload.proposalId,
        rejected_by: event.payload.rejectedBy,
      };
      return { eventSeq: await appendBriefEvent('plan.rejected', event, extra, actor, traceId) };
    },

    saveFailedPlanning: async (brief, event, traceId) => {
      await save(brief);
      const actor: EventActor = { kind: 'system', component: 'planner' };
      await appendBriefEvent('brief.planning_failed', event, {}, actor, traceId);
    },

    ticketKeysOf: (ticketIds) => ticketKeysOf(runner, orgId, ticketIds),
    latestEventSeq: () => eventStore.lastSeq(transaction),
  };
}

/**
 * The Postgres `PlannerStore`, inside a transaction of the brief's planning workflow: the brief,
 * and the planner's jobs, stored as every stage job is.
 */
export function plannerStoreIn(transaction: OrgTransaction, eventStore: EventStore): PlannerStore {
  const pipeline = pipelineStoreIn(transaction, eventStore);
  return {
    ...briefStoreIn(transaction, eventStore),
    lockLatestJob: (runId, stage) => pipeline.lockLatestJob(runId, stage),
    stageWait: (runId, stage, nowEpochMs) => pipeline.stageWait(runId, stage, nowEpochMs),
    queueJob: (job, event, attachments, traceId) =>
      pipeline.queueJob(job, event, attachments, traceId),
    saveAbandoned: (job, event, traceId) => pipeline.saveAbandoned(job, event, traceId),
  };
}
