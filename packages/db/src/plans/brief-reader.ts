import { briefNotFound, projectNotFound, type BriefReader } from '@crewboard/app';
import { err, ok, RunId, type CancellationSignal, type OrgId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { stringField } from '../rows.ts';
import { stageJobColumns, stageJobFrom } from '../stage-jobs/stage-job-rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import {
  briefColumns,
  briefsFrom,
  proposalColumns,
  proposalFrom,
  ticketKeysOfBriefs,
} from './brief-rows.ts';

const projectSql = 'SELECT id FROM projects WHERE org_id = $1 AND id = $2';

const briefSql = `SELECT ${briefColumns} FROM briefs WHERE org_id = $1 AND project_id = $2 AND id = $3`;

const latestProposalSql = `SELECT ${proposalColumns} FROM plan_proposals
WHERE org_id = $1 AND brief_id = $2 ORDER BY number DESC LIMIT 1`;

/** The run of a brief's latest planner job: a range of stage_jobs_brief_idx. */
export const plannerRunSql = `SELECT run_id FROM stage_jobs
WHERE org_id = $1 AND brief_id = $2
ORDER BY queued_at DESC, id DESC
LIMIT 1`;

/** A page of a project's briefs, newest first: a range of briefs_project_idx. */
export const briefPageSql = `SELECT ${briefColumns} FROM briefs
WHERE org_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR id < $3)
ORDER BY id DESC
LIMIT $4`;

const oneJobSql = `SELECT ${stageJobColumns} FROM stage_jobs WHERE org_id = $1 AND id = $2`;

const jobBriefSql = `SELECT ${briefColumns} FROM briefs WHERE org_id = $1 AND id = $2`;

function parsedRunId(text: string): RunId {
  const runId = RunId.parse(text);
  if (!runId.ok) {
    throw new Error('A stored run ID does not parse.');
  }
  return runId.value;
}

/**
 * The Postgres `BriefReader`: each read in a read-only snapshot transaction of the organization, so
 * row-level security applies as well as the `org_id` in the query.
 */
export function createBriefReader(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): BriefReader {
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

  return {
    read: (orgId, projectId, briefId, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        // The snapshot starts here, so the seq and everything read after it agree exactly.
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        if ((await runner.query(projectSql, [orgId, projectId])).rows.length === 0) {
          return err(projectNotFound);
        }
        const found = await runner.query(briefSql, [orgId, projectId, briefId]);
        const [brief] = await briefsFrom(runner, orgId, found.rows);
        if (brief === undefined) {
          return err(briefNotFound);
        }
        const [proposal] = (await runner.query(latestProposalSql, [orgId, briefId])).rows;
        const [planner] = (await runner.query(plannerRunSql, [orgId, briefId])).rows;
        return ok({
          brief,
          ticketKeys: await ticketKeysOfBriefs(runner, orgId, [brief]),
          latestProposal: proposal === undefined ? undefined : proposalFrom(proposal),
          plannerRunId:
            planner === undefined ? undefined : parsedRunId(stringField(planner, 'run_id')),
          eventSeq,
        });
      }),

    list: (orgId, projectId, page, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const eventSeq = await deps.eventStore.lastSeq(transaction);
        if ((await runner.query(projectSql, [orgId, projectId])).rows.length === 0) {
          return err(projectNotFound);
        }
        const rows = await runner.query(briefPageSql, [
          orgId,
          projectId,
          page.beforeId ?? null,
          page.limit,
        ]);
        const briefs = await briefsFrom(runner, orgId, rows.rows);
        return ok({
          briefs,
          ticketKeys: await ticketKeysOfBriefs(runner, orgId, briefs),
          eventSeq,
        });
      }),

    findJobWithBrief: (orgId, jobId, signal) =>
      inSnapshot(orgId, signal, async (transaction) => {
        const runner = queryRunnerOf(transaction);
        const [jobRow] = (await runner.query(oneJobSql, [orgId, jobId])).rows;
        if (jobRow === undefined) {
          return undefined;
        }
        const job = stageJobFrom(jobRow);
        if (job.subject.kind === 'ticket') {
          return { job, brief: undefined };
        }
        const found = await runner.query(jobBriefSql, [orgId, job.subject.briefId]);
        const [planned] = await briefsFrom(runner, orgId, found.rows);
        if (planned === undefined) {
          throw new Error('A planner’s job’s brief is missing.');
        }
        const { title, text } = planned;
        return { job, brief: { title, text } };
      }),
  };
}
