// Starts a brief's planning when a person submits it (ADR 0037).
import type { OutboxConsumer } from '@crewboard/db';
import { eventCatalogue, stageWaitMs } from '@crewboard/domain';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import type { planBrief } from '../workflows/plan-brief.ts';

/**
 * The outbox consumer that starts the planning workflow of each submitted brief. The workflow ID
 * names the brief, so a brief is planned once: a redelivery joins the run that is going, or finds
 * the one that ended (`REJECT_DUPLICATE`), and starts nothing.
 */
export function plannerStarter(deps: {
  readonly client: Client;
  readonly taskQueue: string;
}): OutboxConsumer {
  const { client, taskQueue } = deps;
  return {
    name: 'planner-starter',
    consume: async (transaction, event, signal) => {
      if (event.type !== 'brief.submitted') {
        return;
      }
      // Delivery has already upcast and checked the payload; this gives it its type.
      const payload = eventCatalogue[event.type].checkLatest(event.payload);
      if (!payload.ok) {
        throw new Error(payload.error.message);
      }
      const { project_id: projectId, brief_id: briefId } = payload.value;
      try {
        await client.withAbortSignal(signal, () =>
          client.workflow.start<typeof planBrief>('planBrief', {
            taskQueue,
            workflowId: `brief-${briefId}`,
            workflowIdConflictPolicy: 'USE_EXISTING',
            workflowIdReusePolicy: 'REJECT_DUPLICATE',
            args: [
              {
                ...{ orgId: transaction.orgId, projectId, briefId, traceId: event.traceId },
                waitMs: stageWaitMs,
              },
            ],
          }),
        );
      } catch (error) {
        // The brief's planning has run and ended: a redelivery has nothing left to start.
        if (error instanceof WorkflowExecutionAlreadyStartedError) {
          return;
        }
        throw error;
      }
    },
  };
}
