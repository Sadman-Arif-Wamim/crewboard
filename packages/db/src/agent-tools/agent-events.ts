import type { AgentEventPayload } from '@crewboard/domain';
import type { EventStore } from '../events/event-store.ts';
import type { JsonValue } from '../events/json.ts';
import type { OrgTransaction } from '../transaction.ts';

/**
 * Appends an event an agent's tool call caused, with its run as the actor. `extra` holds what the
 * type adds to the run's IDs.
 */
export async function appendAgentEvent(
  transaction: OrgTransaction,
  eventStore: EventStore,
  event: {
    readonly type: 'tool_call.decided' | 'artifact.attached' | 'review.requested';
    readonly payload: AgentEventPayload;
    readonly extra: { readonly [key: string]: JsonValue };
    readonly traceId: string;
  },
): Promise<void> {
  const { payload } = event;
  const appended = await eventStore.append(transaction, {
    type: event.type,
    version: 1,
    actor: { kind: 'agent', runId: payload.runId },
    traceId: event.traceId,
    payload: {
      org_id: payload.orgId,
      project_id: payload.projectId,
      ticket_id: payload.ticketId,
      run_id: payload.runId,
      job_id: payload.jobId,
      fencing_token: payload.fencingToken,
      ...event.extra,
    },
  });
  if (!appended.ok) {
    throw new Error(appended.error.message);
  }
}
