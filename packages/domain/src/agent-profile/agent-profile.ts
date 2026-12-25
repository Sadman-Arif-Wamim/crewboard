import { err, ok, type DomainError, type OrgId, type Result, type UserId } from '@crewboard/kernel';
import { agentRoles, type AgentRole } from '@crewboard/role-contracts';
import {
  parseEngineName,
  simulatedEngine,
  type EngineName,
  type InvalidEngineName,
} from '../engine/engine.ts';
import { defaultRoleLimits, type RoleLimits } from './role-limits.ts';

export { agentRoles, type AgentRole };

/** The most engines one role may list. */
export const maxEnginesPerRole = 8;

/** Each role's engines, the preferred one first; never empty. */
export type RoleEngines = Readonly<Record<AgentRole, readonly [EngineName, ...EngineName[]]>>;

/** Which engines may fill each role in an organization (ADR 0043), and what a run may use (ADR 0049). */
export interface AgentProfile {
  /** 0 until an admin first edits it, then one more with each edit. */
  readonly revision: number;
  readonly engines: RoleEngines;
  readonly limits: RoleLimits;
}

/** The profile of an organization that never edited one: the simulated agent in every role. */
export const defaultAgentProfile: AgentProfile = {
  revision: 0,
  engines: { planner: [simulatedEngine], builder: [simulatedEngine], qa: [simulatedEngine] },
  limits: defaultRoleLimits,
};

export type InvalidAgentProfile = DomainError<'InvalidAgentProfile'>;
/** Someone else edited the profile since the caller read it. */
export type AgentProfileChanged = DomainError<'AgentProfileChanged'>;

function parseRole(
  role: AgentRole,
  names: readonly string[],
): Result<readonly [EngineName, ...EngineName[]], InvalidAgentProfile | InvalidEngineName> {
  const engines: EngineName[] = [];
  for (const name of names) {
    const engine = parseEngineName(name);
    if (!engine.ok) {
      return engine;
    }
    engines.push(engine.value);
  }
  const [first, ...rest] = engines;
  if (
    first === undefined ||
    engines.length > maxEnginesPerRole ||
    new Set(engines).size !== engines.length
  ) {
    return err({
      code: 'InvalidAgentProfile',
      message: `The ${role} role needs 1 to ${String(maxEnginesPerRole)} engines, each named once.`,
    });
  }
  return ok([first, ...rest]);
}

/** Parses each role's engines, keeping their order. */
export function parseRoleEngines(
  input: Readonly<Record<AgentRole, readonly string[]>>,
): Result<RoleEngines, InvalidAgentProfile | InvalidEngineName> {
  const planner = parseRole('planner', input.planner);
  if (!planner.ok) {
    return planner;
  }
  const builder = parseRole('builder', input.builder);
  if (!builder.ok) {
    return builder;
  }
  const qa = parseRole('qa', input.qa);
  if (!qa.ok) {
    return qa;
  }
  return ok({ planner: planner.value, builder: builder.value, qa: qa.value });
}

/**
 * The engine a runner with the `available` engines fills the role with: the role's first one it
 * has. Undefined when it has none. The order applies to each runner alone: one that has only the
 * role's second choice may still claim a job before one that has the first.
 */
export function engineFor(
  profile: AgentProfile,
  role: AgentRole,
  available: readonly EngineName[],
): EngineName | undefined {
  return profile.engines[role].find((engine) => available.includes(engine));
}

/** The roles a runner with the `available` engines may claim jobs of. */
export function claimableRoles(
  profile: AgentProfile,
  available: readonly EngineName[],
): readonly AgentRole[] {
  return agentRoles.filter((role) => engineFor(profile, role, available) !== undefined);
}

/**
 * The engines a waiting job of the role needs, when no paired runner has any of them; null when one
 * does. `paired` holds the engines of every paired runner.
 */
export function missingEngines(
  profile: AgentProfile,
  role: AgentRole,
  paired: readonly EngineName[],
): readonly EngineName[] | null {
  return engineFor(profile, role, paired) === undefined ? profile.engines[role] : null;
}

/** Recorded when an admin edits the profile. */
export interface AgentProfileUpdated {
  readonly type: 'AgentProfileUpdated';
  readonly version: 2;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly orgId: OrgId;
    readonly updatedBy: UserId;
    readonly profile: AgentProfile;
  };
}

/**
 * Replaces the profile's engines, and its limits if others are given, if it still is the revision the admin read, so two admins
 * editing at once never overwrite each other unseen.
 */
export function decideUpdateAgentProfile(
  current: AgentProfile,
  input: {
    readonly orgId: OrgId;
    readonly expectedRevision: number;
    readonly engines: RoleEngines;
    /** The limits stay as they are without it. */
    readonly limits?: RoleLimits;
    readonly updatedBy: UserId;
    readonly nowEpochMs: number;
  },
): Result<AgentProfileUpdated, AgentProfileChanged> {
  if (input.expectedRevision !== current.revision) {
    return err({
      code: 'AgentProfileChanged',
      message: 'The agent profile was changed since you read it. Read it again, then edit it.',
    });
  }
  return ok({
    type: 'AgentProfileUpdated',
    version: 2,
    occurredAtEpochMs: input.nowEpochMs,
    payload: {
      orgId: input.orgId,
      updatedBy: input.updatedBy,
      profile: {
        revision: current.revision + 1,
        engines: input.engines,
        limits: input.limits ?? current.limits,
      },
    },
  });
}
