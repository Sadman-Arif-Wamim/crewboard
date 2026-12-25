import { runLimitRanges, type RoleLimits, type RunLimits } from '@crewboard/domain';
import { z } from 'zod';

const within = ({ min, max }: { readonly min: number; readonly max: number }) =>
  `${String(min)} to ${String(max)}`;

/** What one run may use (ADR 0049), as every route writes it. */
export const runLimitsSchema = z.object({
  time_minutes: z
    .number()
    .int()
    .describe(
      `The agent’s turn, in minutes: no waiting, no setup and no tests. ${within(runLimitRanges.timeMinutes)}. A stage’s shorter timeout_minutes comes first.`,
    ),
  steps: z
    .number()
    .int()
    .describe(
      `The agent’s tool calls, or its requests to the runner if there are more of those. ${within(runLimitRanges.steps)}.`,
    ),
  output_mib: z
    .number()
    .int()
    .describe(
      `Everything the agent sends the runner during its turn, in MiB. ${within(runLimitRanges.outputMib)}.`,
    ),
});

export const roleLimitsSchema = z.object({
  planner: runLimitsSchema,
  builder: runLimitsSchema,
  qa: runLimitsSchema,
});

function runLimitsOf(body: z.output<typeof runLimitsSchema>): RunLimits {
  return { timeMinutes: body.time_minutes, steps: body.steps, outputMib: body.output_mib };
}

/** The limits a request asks for, for `parseRoleLimits` to check. */
export function roleLimitsOf(body: z.output<typeof roleLimitsSchema>): RoleLimits {
  return {
    planner: runLimitsOf(body.planner),
    builder: runLimitsOf(body.builder),
    qa: runLimitsOf(body.qa),
  };
}
