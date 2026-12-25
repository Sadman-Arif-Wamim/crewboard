// How much one run of a role may use (ADR 0049): the runner stops an agent that goes past any of
// these, whatever its engine.
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { agentRoles, type AgentRole } from '@crewboard/role-contracts';

export interface RunLimits {
  /** The agent's turn, from its prompt to its end: no waiting, no setup and no tests. */
  readonly timeMinutes: number;
  /** The agent's tool calls, or its requests to the runner if there are more of those. */
  readonly steps: number;
  /** Everything the agent sends the runner during its turn. */
  readonly outputMib: number;
}

export type RoleLimits = Readonly<Record<AgentRole, RunLimits>>;

/** The smallest and largest value of each limit. A run's board token lasts two hours by default. */
export const runLimitRanges = {
  timeMinutes: { min: 1, max: 110 },
  steps: { min: 1, max: 10_000 },
  outputMib: { min: 1, max: 256 },
} as const satisfies Record<keyof RunLimits, { readonly min: number; readonly max: number }>;

/** What holds until an admin sets other limits. One ACP message alone may have 8 MiB. */
export const defaultRoleLimits: RoleLimits = {
  planner: { timeMinutes: 30, steps: 200, outputMib: 64 },
  builder: { timeMinutes: 60, steps: 300, outputMib: 64 },
  qa: { timeMinutes: 60, steps: 300, outputMib: 64 },
};

export type InvalidRunLimits = DomainError<'InvalidRunLimits'>;

const names: Record<keyof RunLimits, string> = {
  timeMinutes: 'time limit, in minutes,',
  steps: 'step limit',
  outputMib: 'output limit, in MiB,',
};

function problemOf(role: AgentRole, limits: RunLimits): string | undefined {
  for (const limit of ['timeMinutes', 'steps', 'outputMib'] as const) {
    const { min, max } = runLimitRanges[limit];
    const value = limits[limit];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      return `The ${role} role’s ${names[limit]} must be a whole number from ${String(min)} to ${String(max)}.`;
    }
  }
  return undefined;
}

/** Checks each role's limits against what a limit may be. */
export function parseRoleLimits(limits: RoleLimits): Result<RoleLimits, InvalidRunLimits> {
  for (const role of agentRoles) {
    const message = problemOf(role, limits[role]);
    if (message !== undefined) {
      return err({ code: 'InvalidRunLimits', message });
    }
  }
  return ok(limits);
}

/** A run's limits as events, rows and the API write them. */
export function runLimitsJson({ timeMinutes, steps, outputMib }: RunLimits) {
  return { time_minutes: timeMinutes, steps, output_mib: outputMib };
}

export function roleLimitsJson({ planner, builder, qa }: RoleLimits) {
  return {
    planner: runLimitsJson(planner),
    builder: runLimitsJson(builder),
    qa: runLimitsJson(qa),
  };
}
