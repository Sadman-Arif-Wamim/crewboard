import {
  defaultAgentProfile,
  parseRoleEngines,
  parseRunnerEngines,
  type AgentProfile,
  type EngineName,
} from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import { integerField, stringArrayField } from '../rows.ts';
import type { QueryRunner } from '../transaction.ts';

/** The organization's profile by its primary key; no row until an admin edits it. */
const profileSql = 'SELECT revision, planner, builder, qa FROM agent_profiles WHERE org_id = $1';

/** The organization's agent profile, or the default one (ADR 0043). */
export async function readAgentProfileRow(
  runner: QueryRunner,
  orgId: OrgId,
): Promise<AgentProfile> {
  const [row] = (await runner.query(profileSql, [orgId])).rows;
  if (row === undefined) {
    return defaultAgentProfile;
  }
  const engines = parseRoleEngines({
    planner: stringArrayField(row, 'planner'),
    builder: stringArrayField(row, 'builder'),
    qa: stringArrayField(row, 'qa'),
  });
  if (!engines.ok) {
    throw new Error('A stored agent profile does not parse.');
  }
  return { revision: integerField(row, 'revision'), engines: engines.value };
}

/** An `engines` column, as a runner reported it. */
export function enginesField(row: unknown): readonly EngineName[] {
  const engines = parseRunnerEngines(stringArrayField(row, 'engines'));
  if (!engines.ok) {
    throw new Error('A stored runner’s engines do not parse.');
  }
  return engines.value;
}
