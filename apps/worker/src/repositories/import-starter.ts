// Starts an import when a person asks for one (ADR 0051).
import type { OutboxConsumer } from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import type { importRepository } from '../workflows/import-repository.ts';

/**
 * The outbox consumer that starts the workflow of each requested import. The workflow ID names the
 * attempt, so it runs once: a redelivery joins the run that is going, or finds the one that ended
 * (`REJECT_DUPLICATE`), and starts nothing.
 */
export function importStarter(deps: {
  readonly client: Client;
  readonly taskQueue: string;
}): OutboxConsumer {
  const { client, taskQueue } = deps;
  return {
    name: 'import-starter',
    consume: async (transaction, event, signal) => {
      if (event.type !== 'repository.import_requested') {
        return;
      }
      // Delivery has already upcast and checked the payload; this gives it its type.
      const payload = eventCatalogue[event.type].checkLatest(event.payload);
      if (!payload.ok) {
        throw new Error(payload.error.message);
      }
      const { project_id: projectId, import_id: importId } = payload.value;
      try {
        await client.withAbortSignal(signal, () =>
          client.workflow.start<typeof importRepository>('importRepository', {
            taskQueue,
            workflowId: `import-${importId}`,
            workflowIdConflictPolicy: 'USE_EXISTING',
            workflowIdReusePolicy: 'REJECT_DUPLICATE',
            args: [{ orgId: transaction.orgId, projectId, importId, traceId: event.traceId }],
          }),
        );
      } catch (error) {
        // The import has run and ended: a redelivery has nothing left to start.
        if (error instanceof WorkflowExecutionAlreadyStartedError) {
          return;
        }
        throw error;
      }
    },
  };
}
