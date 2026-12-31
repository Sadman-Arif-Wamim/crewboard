import type { AgentRole, RoleContract } from './contract.ts';
import { builderV1, builderV2, builderV3 } from './contracts/builder.ts';
import { plannerV1, plannerV2 } from './contracts/planner.ts';
import { qaV1, qaV2, qaV3 } from './contracts/qa.ts';

/** Every released version of each role's contract, the current one last. */
export const releasedContracts: Readonly<
  Record<AgentRole, readonly [RoleContract, ...RoleContract[]]>
> = {
  planner: [plannerV1, plannerV2],
  builder: [builderV1, builderV2, builderV3],
  qa: [qaV1, qaV2, qaV3],
};

/** The version of the role's contract that jobs are claimed with now. */
export function currentContract(role: AgentRole): RoleContract {
  const [first, ...later] = releasedContracts[role];
  return later.at(-1) ?? first;
}

/**
 * The contract a job was claimed with, whatever is current now. A job claimed before versions were
 * recorded has none, and gets the first. Throws for a version this release does not have.
 */
export function contractOf(role: AgentRole, version: number | null): RoleContract {
  const found = releasedContracts[role].find((contract) => contract.version === (version ?? 1));
  if (found === undefined) {
    throw new Error(`The ${role} contract has no version ${String(version)}.`);
  }
  return found;
}
