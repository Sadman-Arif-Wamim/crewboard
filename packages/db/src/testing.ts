// Checks for tests of code built on this package, such as every outbox consumer.
import { isDeepStrictEqual } from 'node:util';
import type { OrgId } from '@crewboard/kernel';
import { readSql, type ReadEvent } from './events/event-store.ts';
import type { OutboxConsumer } from './outbox/delivery.ts';
export {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from './test-support/postgres.ts';
export {
  anOrganization,
  aPairedRunner,
  aQueuedStageJob,
  aReadyProject,
  aUser,
  exampleBaseCommit,
} from './test-support/seed.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from './transaction.ts';

/**
 * The plan of `readEvents`' query, run with `EXPLAIN (ANALYZE, BUFFERS)` as the given pool's role
 * acting for `orgId`, so row-level security is part of it: for pull requests that put the query
 * on a hot path. It runs the query, so give it a role that may.
 */
export async function explainReadEvents(
  pool: TransactionPool,
  query: { readonly orgId: OrgId; readonly afterSeq: number; readonly limit: number },
): Promise<string> {
  return withOrgTransaction(
    pool,
    query.orgId,
    async (transaction) => {
      const plan = await queryRunnerOf(transaction).query(`EXPLAIN (ANALYZE, BUFFERS) ${readSql}`, [
        query.orgId,
        query.afterSeq,
        query.limit,
      ]);
      return plan.rows
        .map((row) =>
          typeof row === 'object' && row !== null && 'QUERY PLAN' in row
            ? String(row['QUERY PLAN'])
            : '',
        )
        .join('\n');
    },
    { signal: AbortSignal.timeout(30_000) },
  );
}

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
