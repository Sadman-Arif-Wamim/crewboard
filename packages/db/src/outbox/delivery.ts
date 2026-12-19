import type { EventCatalogue } from '@crewboard/domain';
import { OrgId, type EventId } from '@crewboard/kernel';
import { readEvent, type ReadEvent } from '../events/event-store.ts';
import { queryOnce, type Pingable } from '../pool.ts';
import { booleanField, dateField, numberField, stringField, nullableStringField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type QueryRunner,
  type TransactionPool,
} from '../transaction.ts';

/** Something the outbox hands every event to, at least once and in `seq` order per organization. */
export interface OutboxConsumer {
  /** Names the consumer in failures, such as `scheduler`. */
  readonly name: string;
  /**
   * Handles one event. It must be idempotent by `event.id`, because an event can arrive again
   * after a crash. Database effects go through `transaction`, which also marks the event
   * delivered; effects outside the database happen before this resolves. Throwing leaves the
   * event undelivered and stops its organization's batch there.
   */
  consume(transaction: OrgTransaction, event: ReadEvent, signal: AbortSignal): Promise<void>;
}

export interface OutboxDeliveryDeps {
  readonly pool: TransactionPool;
  /** Upcasts each event to the latest version of its type before consumers see it. */
  readonly catalogue: EventCatalogue;
  /** Every event goes to each of these, in this order. */
  readonly consumers: readonly OutboxConsumer[];
  /**
   * Runs `work` as part of the trace that wrote the event, so what its consumers start belongs to
   * it (ADR 0039). Left out, they run in the caller's context.
   */
  readonly inTrace?: <T>(traceparent: string, work: () => Promise<T>) => Promise<T>;
  /** The most events one batch delivers. Defaults to 100. */
  readonly batchSize?: number;
  /** The longest any one statement may run, consumers' included. Defaults to 5 seconds. */
  readonly statementTimeoutMs?: number;
}

/** What one batch did for an organization. */
export type OutboxBatchOutcome =
  /** Another dispatcher is delivering the organization; nothing was read. */
  | { readonly kind: 'busy' }
  | {
      readonly kind: 'delivered';
      readonly count: number;
      /** Whether the batch was full, so more events may be waiting. */
      readonly mayHaveMore: boolean;
    }
  /** A consumer threw. The events before it were delivered; it and those after it were not. */
  | {
      readonly kind: 'failed';
      readonly count: number;
      readonly eventId: EventId;
      readonly seq: number;
      readonly consumer: string;
      readonly error: unknown;
    };

/**
 * Separates this lock from every other advisory lock: the two-integer keys never overlap the
 * single-bigint keys of idempotency records and migrations (ADR 0018, ADR 0021).
 */
const outboxLockClass = 21;

const claimSql = 'SELECT pg_try_advisory_xact_lock($1, hashtext($2::text)) AS claimed';

/** Exported for the integration test, which prints its query plan. */
export const undeliveredSql = `
SELECT e.id, e.seq, e.type, e.version, e.occurred_at, e.actor, e.trace_id, e.payload, o.traceparent
FROM outbox AS o
JOIN events AS e ON e.id = o.event_id
WHERE o.org_id = $1 AND o.delivered_at IS NULL
ORDER BY e.seq
LIMIT $2`;

const markSql =
  'UPDATE outbox SET delivered_at = now() WHERE event_id = $1 AND delivered_at IS NULL RETURNING event_id';

async function claimOrganization(runner: QueryRunner, orgId: OrgId): Promise<boolean> {
  const claimed = await runner.query(claimSql, [outboxLockClass, orgId]);
  return booleanField(claimed.rows[0], 'claimed');
}

/**
 * Hands one event to every consumer and marks it delivered, inside a savepoint, so a failure
 * undoes only this event's effects. Returns the consumer that failed, if one did.
 */
async function deliverOne(
  runner: QueryRunner,
  transaction: OrgTransaction,
  consumers: readonly OutboxConsumer[],
  event: ReadEvent,
  signal: AbortSignal,
): Promise<{ readonly consumer: string; readonly error: unknown } | undefined> {
  await runner.query('SAVEPOINT outbox_event', []);
  for (const consumer of consumers) {
    try {
      await consumer.consume(transaction, event, signal);
    } catch (error) {
      // An abort stops the whole batch; it says nothing about the consumer.
      signal.throwIfAborted();
      await runner.query('ROLLBACK TO SAVEPOINT outbox_event', []);
      return { consumer: consumer.name, error };
    }
  }
  const marked = await runner.query(markSql, [event.id]);
  if (marked.rows.length !== 1) {
    throw new Error(`Expected to mark event ${String(event.seq)} delivered exactly once.`);
  }
  await runner.query('RELEASE SAVEPOINT outbox_event', []);
  return undefined;
}

/**
 * Delivers the organization's next undelivered events, in `seq` order, in one transaction. Only
 * one dispatcher delivers an organization at a time: if another holds it, this returns `busy` at
 * once. A crash or an abort rolls the whole batch back, so its events arrive again, in order.
 * Throws on database faults, and if a stored event cannot be upcast.
 */
export async function deliverOutboxBatch(
  deps: OutboxDeliveryDeps,
  orgId: OrgId,
  signal: AbortSignal,
): Promise<OutboxBatchOutcome> {
  const batchSize = deps.batchSize ?? 100;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`Expected a positive integer batch size, got ${String(batchSize)}.`);
  }
  return withOrgTransaction(
    deps.pool,
    orgId,
    async (transaction): Promise<OutboxBatchOutcome> => {
      const runner = queryRunnerOf(transaction);
      if (!(await claimOrganization(runner, orgId))) {
        return { kind: 'busy' };
      }
      const rows = await runner.query(undeliveredSql, [orgId, batchSize]);
      const queued = rows.rows.map((row) => ({
        event: readEvent(deps.catalogue, row),
        traceparent: nullableStringField(row, 'traceparent'),
      }));
      let count = 0;
      for (const { event, traceparent } of queued) {
        const deliver = () => deliverOne(runner, transaction, deps.consumers, event, signal);
        const failure = await (traceparent === null || deps.inTrace === undefined
          ? deliver()
          : deps.inTrace(traceparent, deliver));
        if (failure !== undefined) {
          return { kind: 'failed', count, eventId: event.id, seq: event.seq, ...failure };
        }
        count += 1;
      }
      return { kind: 'delivered', count, mayHaveMore: count === batchSize };
    },
    {
      signal,
      ...(deps.statementTimeoutMs === undefined
        ? {}
        : { statementTimeoutMs: deps.statementTimeoutMs }),
    },
  );
}

/** An organization with undelivered events. */
export interface OutboxBacklog {
  readonly orgId: OrgId;
  /** When its oldest undelivered event was queued, in milliseconds since the epoch. */
  readonly oldestQueuedAtMs: number;
}

/**
 * Lists up to `maxOrgs` organizations with undelivered events, oldest backlog first. Runs as
 * crewboard_app through a function that reads across organizations but returns no events
 * (ADR 0021).
 */
export async function outboxBacklog(
  pool: Pingable,
  options: { readonly maxOrgs: number; readonly signal: AbortSignal },
): Promise<readonly OutboxBacklog[]> {
  const result = await queryOnce(
    pool,
    'SELECT org_id, oldest_created_at FROM public.crewboard_outbox_backlog($1)',
    options.signal,
    [options.maxOrgs],
  );
  const rows =
    typeof result === 'object' && result !== null && 'rows' in result ? result.rows : undefined;
  if (!Array.isArray(rows)) {
    throw new Error('Expected the backlog function to return rows.');
  }
  return rows.map((row: unknown) => {
    const orgId = OrgId.parse(stringField(row, 'org_id'));
    if (!orgId.ok) {
      throw new Error('The backlog function returned an invalid organization ID.');
    }
    return { orgId: orgId.value, oldestQueuedAtMs: dateField(row, 'oldest_created_at').getTime() };
  });
}

/**
 * How long the oldest undelivered event, across organizations, has waited, in seconds; 0 when
 * none is waiting. Measured by Postgres against the clock that queued the events, through a
 * function that returns this one number (ADR 0021).
 */
export async function outboxLagSeconds(pool: Pingable, signal: AbortSignal): Promise<number> {
  const result = await queryOnce(
    pool,
    'SELECT public.crewboard_outbox_lag_seconds() AS lag_seconds',
    signal,
  );
  const rows =
    typeof result === 'object' && result !== null && 'rows' in result ? result.rows : undefined;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Expected the lag function to return exactly one row.');
  }
  return numberField(rows[0], 'lag_seconds');
}
