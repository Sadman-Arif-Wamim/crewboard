// Checks for tests of code built on this package, such as every outbox consumer.
import { isDeepStrictEqual } from 'node:util';
import type { OrgId } from '@crewboard/kernel';
import type { ReadEvent } from './events/event-store.ts';
import type { OutboxConsumer } from './outbox/delivery.ts';
import { withOrgTransaction, type OrgTransaction, type TransactionPool } from './transaction.ts';

export interface ConsumerIdempotencyCheck<Observed> {
  readonly pool: TransactionPool;
  readonly orgId: OrgId;
  readonly consumer: OutboxConsumer;
  /** An event of `orgId`, as the outbox would hand it over. */
  readonly event: ReadEvent;
  /** Reads what the consumer affects, such as its rows or the calls a fake received. */
  readonly observe: (transaction: OrgTransaction) => Promise<Observed>;
}

/**
 * Delivers the same event to `consumer` twice, in separate committed transactions as a redelivery
 * after a crash would, and throws unless `observe` sees the same thing after each delivery.
 */
export async function checkConsumerIdempotent<Observed>(
  check: ConsumerIdempotencyCheck<Observed>,
): Promise<void> {
  const deliverAndObserve = (): Promise<Observed> =>
    withOrgTransaction(
      check.pool,
      check.orgId,
      async (transaction) => {
        const signal = AbortSignal.timeout(20_000);
        await check.consumer.consume(transaction, check.event, signal);
        return check.observe(transaction);
      },
      { signal: AbortSignal.timeout(30_000) },
    );
  const once = await deliverAndObserve();
  const twice = await deliverAndObserve();
  if (!isDeepStrictEqual(once, twice)) {
    throw new Error(
      `Consumer ${check.consumer.name} is not idempotent: delivering event ${check.event.id} again changed what it observed.`,
    );
  }
}
