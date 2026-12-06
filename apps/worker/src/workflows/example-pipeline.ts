// Workflow code runs in Temporal's deterministic sandbox and is replayed from history (ADR 0004).
// It must not read the clock, use randomness or perform I/O; time comes from `sleep` and
// `condition`, and every effect happens in an activity. eslint.config.js restricts its imports.
import { TicketId } from '@crewboard/kernel';
import {
  ApplicationFailure,
  condition,
  defineSignal,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import type { ExampleActivities, StageReport } from '../activities/example-activities.ts';

/** How long the pipeline pauses between the stage and the gate. */
export const cooldownMs = 60_000;
/** How long the gate waits for a person before it expires. */
export const gateTimeoutMs = 7 * 24 * 60 * 60 * 1000;

export interface ExamplePipelineInput {
  readonly ticketId: string;
}

export type ExamplePipelineResult =
  | { readonly kind: 'approved'; readonly report: StageReport }
  | { readonly kind: 'gate-expired'; readonly report: StageReport };

/** A person approves the gate. A signal that arrives before the gate opens is remembered. */
export const approveSignal = defineSignal('approve');

const { runStage } = proxyActivities<ExampleActivities>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '30 seconds',
  retry: {
    initialInterval: '1 second',
    backoffCoefficient: 2,
    maximumInterval: '1 minute',
    maximumAttempts: 5,
  },
});

/**
 * Stands in for a ticket pipeline: runs one stage as an activity, pauses on a timer, then
 * waits for a person's approval with a deadline, like a human gate.
 */
export async function examplePipeline(input: ExamplePipelineInput): Promise<ExamplePipelineResult> {
  const ticketId = TicketId.parse(input.ticketId);
  if (!ticketId.ok) {
    throw ApplicationFailure.nonRetryable(ticketId.error.message, ticketId.error.code);
  }

  let approved = false;
  setHandler(approveSignal, () => {
    approved = true;
  });

  const report = await runStage({ ticketId: ticketId.value, stage: 'build' });
  await sleep(cooldownMs);
  const approvedInTime = await condition(() => approved, gateTimeoutMs);
  return approvedInTime ? { kind: 'approved', report } : { kind: 'gate-expired', report };
}
