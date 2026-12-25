import { repositoryStoreIn, type EventStore, type OutboxConsumer } from '@crewboard/db';
import { eventCatalogue, seedOf } from '@crewboard/domain';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import type { provisionRepository } from '../workflows/provision-repository.ts';

export interface RepositoryProvisionerDeps {
  readonly client: Client;
  readonly taskQueue: string;
  readonly eventStore: EventStore;
}

/** The workflow ID for a project's repository: one per project, ever (ADR 0025). */
export function repositoryWorkflowId(projectId: string): string {
  return `repository-${projectId}`;
}

/**
 * The outbox consumer that starts a project's repository workflow when the project is created.
 * Idempotent by project, through the workflow ID: a redelivery while the workflow runs joins it
 * (`USE_EXISTING`), and one after it has closed is refused (`REJECT_DUPLICATE`), so a failed
 * workflow stays failed until an operator resets it.
 */
export function repositoryProvisioner(deps: RepositoryProvisionerDeps): OutboxConsumer {
  return {
    name: 'repository-provisioner',
    consume: async (transaction, event, signal) => {
      if (event.type !== 'project.created') {
        return;
      }
      // Delivery has already upcast and checked the payload; this gives it its type.
      const payload = eventCatalogue['project.created'].checkLatest(event.payload);
      if (!payload.ok) {
        throw new Error(payload.error.message);
      }
      const { org_id: orgId, project_id: projectId } = payload.value;
      // A project.created without its project is a bug: throwing holds the organization's
      // delivery here until it is fixed (ADR 0021).
      const startingPoint = await repositoryStoreIn(transaction, deps.eventStore).startingPointOf(
        projectId,
      );
      if (!startingPoint.ok) {
        throw new Error(startingPoint.error.message);
      }
      // Its repository comes from an import, which a person starts (ADR 0051).
      if (startingPoint.value.kind === 'import') {
        return;
      }
      try {
        await deps.client.withAbortSignal(signal, () =>
          deps.client.workflow.start<typeof provisionRepository>('provisionRepository', {
            taskQueue: deps.taskQueue,
            workflowId: repositoryWorkflowId(projectId),
            workflowIdConflictPolicy: 'USE_EXISTING',
            workflowIdReusePolicy: 'REJECT_DUPLICATE',
            args: [
              {
                orgId,
                projectId,
                seed: seedOf(startingPoint.value) ?? null,
                createdAtEpochMs: Date.parse(event.occurredAt),
                traceId: event.traceId,
              },
            ],
          }),
        );
      } catch (error) {
        // The workflow ran before and has closed, whether it succeeded or failed.
        if (error instanceof WorkflowExecutionAlreadyStartedError) {
          return;
        }
        throw error;
      }
    },
  };
}
