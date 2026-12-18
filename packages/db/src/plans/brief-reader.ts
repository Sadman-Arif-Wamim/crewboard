import { briefNotFound, projectNotFound, type BriefReader } from '@crewboard/app';
import { err, ok, type CancellationSignal, type OrgId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { stageJobColumns, stageJobFrom } from '../stage-jobs/stage-job-rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { briefColumns, briefFrom, proposalColumns, proposalFrom } from './brief-rows.ts';

const projectSql = 'SELECT id FROM projects WHERE org_id = $1 AND id = $2';

const briefSql = `SELECT ${briefColumns} FROM briefs WHERE org_id = $1 AND project_id = $2 AND id = $3`;

const latestProposalSql = `SELECT ${proposalColumns} FROM plan_proposals
WHERE org_id = $1 AND brief_id = $2 ORDER BY number DESC LIMIT 1`;

const oneJobSql = `SELECT ${stageJobColumns} FROM stage_jobs WHERE org_id = $1 AND id = $2`;

const jobBriefSql = `SELECT ${briefColumns} FROM briefs WHERE org_id = $1 AND id = $2`;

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
        const [row] = (await runner.query(briefSql, [orgId, projectId, briefId])).rows;
        if (row === undefined) {
          return err(briefNotFound);
        }
        const [proposal] = (await runner.query(latestProposalSql, [orgId, briefId])).rows;
        return ok({
          brief: briefFrom(row),
          latestProposal: proposal === undefined ? undefined : proposalFrom(proposal),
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
        const [row] = (await runner.query(jobBriefSql, [orgId, job.subject.briefId])).rows;
        if (row === undefined) {
          throw new Error('A planner’s job’s brief is missing.');
        }
        const { title, text } = briefFrom(row);
        return { job, brief: { title, text } };
      }),
  };
}
