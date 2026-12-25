import type { RunUsage } from '@crewboard/domain';
import { z } from 'zod';

const tokenCount = z.number().int().nullable();

/** What a finished run used, as the API shows it. */
export const runUsageSchema = z
  .object({
    turn_ms: z.number().int().describe('The agent’s turn, up to when it ended or was stopped.'),
    steps: z.number().int(),
    output_bytes: z.number().int(),
    tokens: z
      .object({
        total: tokenCount,
        input: tokenCount,
        cached_input: tokenCount,
        cached_write: tokenCount,
        output: tokenCount,
      })
      .nullable()
      .describe(
        'Reported by the engine and not checked by crewboard; each null when it was not reported.',
      ),
  })
  .nullable()
  .describe(
    'What the run used, as its runner counted it; null when its agent never began, or for a job completed before this was counted.',
  );

export function runUsageBody(used: RunUsage | undefined): z.infer<typeof runUsageSchema> {
  if (used === undefined) {
    return null;
  }
  const { turnMs, steps, outputBytes, tokens } = used;
  return {
    ...{ turn_ms: turnMs, steps, output_bytes: outputBytes },
    tokens:
      tokens === null
        ? null
        : {
            ...{ total: tokens.total, input: tokens.input, cached_input: tokens.cachedInput },
            ...{ cached_write: tokens.cachedWrite, output: tokens.output },
          },
  };
}

const count = z.number().int().min(0);
const reported = z.number().nullable();

/** What a runner says the run used; what an engine says is checked later. */
export const reportedUsageSchema = z
  .object({
    turn_ms: count.describe('The agent’s turn, up to when it ended or was stopped.'),
    steps: count,
    output_bytes: count,
    tokens: z
      .object({
        total: reported,
        input: reported,
        cached_input: reported,
        cached_write: reported,
        output: reported,
      })
      .nullable()
      .describe(
        'What the engine says it spent; null when it said nothing. A number that is not whole, negative or over a billion is stored as null.',
      ),
  })
  .describe('What the run used of its limits (ADR 0049). Left out when no turn began.');

export function reportedUsageOf(body: z.output<typeof reportedUsageSchema>): RunUsage {
  const { tokens } = body;
  return {
    ...{ turnMs: body.turn_ms, steps: body.steps, outputBytes: body.output_bytes },
    tokens:
      tokens === null
        ? null
        : {
            ...{ total: tokens.total, input: tokens.input, cachedInput: tokens.cached_input },
            ...{ cachedWrite: tokens.cached_write, output: tokens.output },
          },
  };
}
