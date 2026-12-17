import type { ToolCallLog } from '@crewboard/app';
import type { EventStore } from '../events/event-store.ts';
import { withAbortSignal } from '../abort-signal.ts';
import { withOrgTransaction, type OrgTransaction, type TransactionPool } from '../transaction.ts';
import { appendAgentEvent } from './agent-events.ts';

/** Records decisions inside `transaction`, so each commits with what its call wrote. */
export function toolCallLogIn(transaction: OrgTransaction, eventStore: EventStore): ToolCallLog {
  return {
    record: ({ payload }, traceId) =>
      appendAgentEvent(transaction, eventStore, {
        type: 'tool_call.decided',
        payload,
        extra: { tool: payload.tool, decision: payload.decision, reason: payload.reason },
        traceId,
      }),
  };
}

/** Records each decision in a transaction of its own, for tools that only read. */
export function createToolCallLog(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one record may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): ToolCallLog {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  return {
    record: (decided, traceId, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          decided.payload.orgId,
          (transaction) =>
            toolCallLogIn(transaction, deps.eventStore).record(decided, traceId, signal),
          { signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]) },
        ),
      ),
  };
}
