// What jobs that no runner has claimed wait for, and for how long (ADRs 0043 and 0050).
import type { StageWait } from '@crewboard/app';
import {
  agentRoles,
  jobWaitMs,
  missingEngines,
  type AgentRole,
  type EngineName,
} from '@crewboard/domain';
import type { OrgId, RunId } from '@crewboard/kernel';
import { enginesField, readAgentProfileRow } from '../agent-profiles/agent-profile-rows.ts';
import { dateField, nullableDateField, stringField } from '../rows.ts';
import { roleSql } from '../stage-jobs/stage-job-rows.ts';
import type { QueryRunner } from '../transaction.ts';

/** What each paired runner said it can start, with its last claim. */
const pairedEnginesSql = 'SELECT engines FROM runners WHERE org_id = $1 AND revoked_at IS NULL';

/** Every attempt at a run's stage: a range of `UNIQUE (org_id, run_id, stage, attempt)`. */
export const stageJobTimesSql = `SELECT ${roleSql} AS role, status, queued_at, leased_at, lease_expires_at,
  coalesce(completed_at, abandoned_at) AS ended_at
FROM stage_jobs
WHERE org_id = $1 AND run_id = $2 AND stage = $3
ORDER BY attempt`;

/**
 * Answers, for any role, the engines a waiting job of it needs, when no paired runner has any of
 * them; null when one does.
 */
export async function missingEnginesIn(
  runner: QueryRunner,
  orgId: OrgId,
): Promise<(role: AgentRole) => readonly EngineName[] | null> {
  const profile = await readAgentProfileRow(runner, orgId);
  const paired = (await runner.query(pairedEnginesSql, [orgId])).rows.flatMap(enginesField);
  return (role) => missingEngines(profile, role, paired);
}

/** The role of a row that selects `roleSql` as `role`. */
export function agentRoleField(row: unknown): AgentRole {
  const stored = stringField(row, 'role');
  const role = agentRoles.find((candidate) => candidate === stored);
  if (role === undefined) {
    throw new Error('A stored stage job has an unknown role.');
  }
  return role;
}

export async function stageWaitOf(
  runner: QueryRunner,
  orgId: OrgId,
  { runId, stage, nowEpochMs }: { runId: RunId; stage: string; nowEpochMs: number },
): Promise<StageWait> {
  const { rows } = await runner.query(stageJobTimesSql, [orgId, runId, stage]);
  const jobs = rows.map((row) =>
    jobWaitMs(
      {
        isQueued: stringField(row, 'status') === 'queued',
        queuedAtEpochMs: dateField(row, 'queued_at').getTime(),
        leasedAtEpochMs: nullableDateField(row, 'leased_at')?.getTime() ?? null,
        leaseExpiresAtEpochMs: nullableDateField(row, 'lease_expires_at')?.getTime() ?? null,
        endedAtEpochMs: nullableDateField(row, 'ended_at')?.getTime() ?? null,
      },
      nowEpochMs,
    ),
  );
  const waitedMs = jobs.reduce((sum, job) => sum + job.waitedMs, 0);
  const latest = rows.at(-1);
  if (latest === undefined || jobs.at(-1)?.isWaiting !== true) {
    return { waitedMs, waitingFor: null };
  }
  const engines = (await missingEnginesIn(runner, orgId))(agentRoleField(latest));
  return { waitedMs, waitingFor: { engines } };
}
