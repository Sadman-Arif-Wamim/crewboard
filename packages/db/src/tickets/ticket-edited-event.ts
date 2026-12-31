import type { TicketEdited } from '@crewboard/domain';
import type { EventStore } from '../events/event-store.ts';
import type { OrgTransaction } from '../transaction.ts';

/** Appends `ticket.edited`: who changed which fields, and never what they hold (ADR 0058). */
export async function appendTicketEdited(
  transaction: OrgTransaction,
  eventStore: EventStore,
  { version, payload }: TicketEdited,
  traceId: string,
): Promise<{ readonly eventSeq: number }> {
  const appended = await eventStore.append(transaction, {
    ...{ type: 'ticket.edited', version, traceId },
    actor: { kind: 'user', userId: payload.editedBy },
    payload: {
      org_id: transaction.orgId,
      project_id: payload.projectId,
      ticket_id: payload.ticketId,
      edited_by: payload.editedBy,
      fields: [...payload.fields],
    },
  });
  if (!appended.ok) {
    throw new Error(appended.error.message);
  }
  return { eventSeq: appended.value.seq };
}
