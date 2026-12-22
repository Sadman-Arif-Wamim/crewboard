import { currentContract, type AgentRole } from '@crewboard/role-contracts';
import type { ClaimedJob } from '../api.ts';

/** The role's current contract, as a claim gives it to the runner. */
export function claimedContract(role: AgentRole): ClaimedJob['contract'] {
  const { version, instructions, permissions } = currentContract(role);
  return { version, instructions, permissions };
}
