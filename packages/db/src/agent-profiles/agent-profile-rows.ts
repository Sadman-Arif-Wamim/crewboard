import {
  defaultAgentProfile,
  defaultRoleLimits,
  parseRoleLimits,
  parseRoleEngines,
  parseRunnerEngines,
  type AgentProfile,
  type EngineName,
  type RoleLimits,
  type RunLimits,
} from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import { integerField, jsonField, stringArrayField } from '../rows.ts';
import type { QueryRunner } from '../transaction.ts';

/** The organization's profile by its primary key; no row until an admin edits it. */
const profileSql =
  'SELECT revision, planner, builder, qa, limits FROM agent_profiles WHERE org_id = $1';

/** One run's limits as `runLimitsJson` writes them. */
export function runLimitsFrom(stored: unknown): RunLimits {
  return {
    timeMinutes: integerField(stored, 'time_minutes'),
    steps: integerField(stored, 'steps'),
    outputMib: integerField(stored, 'output_mib'),
  };
}

/** The `limits` column; null for a profile whose limits nobody has set. */
function roleLimitsFrom(stored: unknown): RoleLimits {
  if (stored === null) {
    return defaultRoleLimits;
  }
  const limits = parseRoleLimits({
    planner: runLimitsFrom(jsonField(stored, 'planner')),
    builder: runLimitsFrom(jsonField(stored, 'builder')),
    qa: runLimitsFrom(jsonField(stored, 'qa')),
  });
  if (!limits.ok) {
    throw new Error('A stored agent profile’s limits do not parse.');
  }
  return limits.value;
}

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
  return {
    revision: integerField(row, 'revision'),
    engines: engines.value,
    limits: roleLimitsFrom(jsonField(row, 'limits')),
  };
}

/** An `engines` column, as a runner reported it. */
export function enginesField(row: unknown): readonly EngineName[] {
  const engines = parseRunnerEngines(stringArrayField(row, 'engines'));
  if (!engines.ok) {
    throw new Error('A stored runner’s engines do not parse.');
  }
  return engines.value;
}
