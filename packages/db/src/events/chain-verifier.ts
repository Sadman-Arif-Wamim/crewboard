import { map, type Result } from '@crewboard/kernel';
import { bytesField, dateField, integerField, jsonField, stringField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction, type QueryRunner } from '../transaction.ts';
import {
  checkHead,
  checkLinks,
  checkNothingBeyondHead,
  emptyChain,
  type ChainBroken,
  type ChainPosition,
  type StoredEvent,
} from './hash-chain.ts';
import { checkStorableJson, type JsonValue } from './json.ts';

export interface VerifyChainOptions {
  /** How many events to read per query. Defaults to 1,000. */
  readonly pageSize?: number;
}

function storedJson(row: unknown, column: string): JsonValue {
  const value = checkStorableJson(jsonField(row, column));
  if (!value.ok) {
    throw new Error(`Stored ${column} is not JSON: ${value.error.path} ${value.error.reason}.`);
  }
  return value.value;
}

function storedEvent(row: unknown): StoredEvent {
  return {
    envelope: {
      id: stringField(row, 'id'),
      org_id: stringField(row, 'org_id'),
      seq: integerField(row, 'seq'),
      type: stringField(row, 'type'),
      version: integerField(row, 'version'),
      occurred_at: dateField(row, 'occurred_at').toISOString(),
      actor: storedJson(row, 'actor'),
      trace_id: stringField(row, 'trace_id'),
      payload: storedJson(row, 'payload'),
    },
    prevHash: bytesField(row, 'prev_hash'),
    hash: bytesField(row, 'hash'),
  };
}

async function readHead(
  runner: QueryRunner,
  transaction: OrgTransaction,
): Promise<ChainPosition | undefined> {
  const heads = await runner.query(
    'SELECT last_seq, last_hash FROM org_event_heads WHERE org_id = $1',
    [transaction.orgId],
  );
  const row = heads.rows[0];
  return row === undefined
    ? undefined
    : { seq: integerField(row, 'last_seq'), hash: bytesField(row, 'last_hash') };
}

const firstBeyondSql = 'SELECT seq FROM events WHERE org_id = $1 AND seq > $2 ORDER BY seq LIMIT 1';

const pageSql = `
SELECT id, org_id, seq, type, version, occurred_at, actor, trace_id, payload, prev_hash, hash
FROM events
WHERE org_id = $1 AND seq > $2 AND seq <= $3
ORDER BY seq
LIMIT $4`;

/**
 * Recomputes the transaction's organization's hash chain from what Postgres returns and reports
 * the first broken link: a missing or reordered event, a wrong previous hash, an event whose
 * contents changed, a head row that disagrees with the last event, or an event beyond the head.
 * On success, returns where the chain ends. Events appended while it runs are left for the next
 * run and are not mistaken for events beyond the head.
 */
export async function verifyChain(
  transaction: OrgTransaction,
  options: VerifyChainOptions = {},
): Promise<Result<ChainPosition, ChainBroken>> {
  const pageSize = options.pageSize ?? 1_000;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`Expected a positive integer page size, got ${String(pageSize)}.`);
  }
  const runner = queryRunnerOf(transaction);

  // Reading the head first bounds the walk: every event up to its seq committed before it did.
  const head = await readHead(runner, transaction);
  const lastSeq = head?.seq ?? 0;

  let position = emptyChain;
  for (;;) {
    const page = await runner.query(pageSql, [transaction.orgId, position.seq, lastSeq, pageSize]);
    const linked = checkLinks(position, page.rows.map(storedEvent));
    if (!linked.ok) {
      return linked;
    }
    position = linked.value;
    if (page.rows.length < pageSize) {
      break;
    }
  }

  const headChecked = checkHead(position, head);
  if (!headChecked.ok) {
    return headChecked;
  }
  const beyond = await runner.query(firstBeyondSql, [transaction.orgId, position.seq]);
  const beyondRow = beyond.rows[0];
  if (beyondRow === undefined) {
    return headChecked;
  }
  // An append writes its event and moves the head in one transaction, so reading the head again
  // now sees any append that committed before the event above was found.
  const headNow = await readHead(runner, transaction);
  const end = position;
  return map(checkNothingBeyondHead(integerField(beyondRow, 'seq'), headNow?.seq ?? 0), () => end);
}
