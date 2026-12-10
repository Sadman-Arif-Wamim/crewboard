import { OrgId } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { withOrgTransaction, type TransactionPool } from '../transaction.ts';
import { verifyChain } from './chain-verifier.ts';

// The verifier's queries are answered by a fake connection, to reach orderings that real
// Postgres produces only by chance, such as an append landing while the verifier runs. Real
// chains are verified against Postgres in event-store.int.test.ts.

const parsedOrgId = OrgId.parse('01936d8a-0000-7000-8000-000000000001');
if (!parsedOrgId.ok) {
  throw new Error('Invalid test organization ID.');
}
const orgId = parsedOrgId.value;

type Rows = readonly Record<string, unknown>[];

const aHead = (seq: number): Rows => [{ last_seq: String(seq), last_hash: Buffer.alloc(32) }];

/**
 * A pool whose head reads return `heads` in turn, whose event pages are empty, and whose search
 * for an event beyond the head returns `beyond`.
 */
function aPoolAnswering(answers: { readonly heads: readonly Rows[]; readonly beyond: Rows }) {
  const heads = [...answers.heads];
  const statements: string[] = [];
  const pool: TransactionPool = {
    connect: () =>
      Promise.resolve({
        query: (text: string) => {
          statements.push(text);
          if (text.includes('FROM org_event_heads')) {
            const next = heads.shift();
            if (next === undefined) {
              throw new Error('The head was read more often than the test expected.');
            }
            return Promise.resolve({ rows: [...next] });
          }
          if (text.includes('LIMIT 1')) {
            return Promise.resolve({ rows: [...answers.beyond] });
          }
          return Promise.resolve({ rows: [] });
        },
        release: () => undefined,
        on: () => undefined,
        off: () => undefined,
      }),
  };
  return { pool, statements };
}

function verifyWith(pool: TransactionPool) {
  return withOrgTransaction(pool, orgId, (transaction) => verifyChain(transaction), {
    signal: AbortSignal.timeout(1_000),
  });
}

describe('verifyChain looking beyond the head', () => {
  it('accepts an empty chain without reading the head twice', async () => {
    const { pool, statements } = aPoolAnswering({ heads: [[]], beyond: [] });
    await expect(verifyWith(pool)).resolves.toEqual({
      ok: true,
      value: { seq: 0, hash: new Uint8Array(32) },
    });
    expect(statements.filter((text) => text.includes('FROM org_event_heads'))).toHaveLength(1);
  });

  it('accepts an event appended after the head was first read', async () => {
    const { pool } = aPoolAnswering({ heads: [[], aHead(1)], beyond: [{ seq: '1' }] });
    await expect(verifyWith(pool)).resolves.toEqual({
      ok: true,
      value: { seq: 0, hash: new Uint8Array(32) },
    });
  });

  it('reports events when the organization has no head row', async () => {
    const { pool } = aPoolAnswering({ heads: [[], []], beyond: [{ seq: '1' }] });
    await expect(verifyWith(pool)).resolves.toMatchObject({
      ok: false,
      error: { code: 'ChainBroken', seq: 1, reason: 'head-mismatch' },
    });
  });

  it('refuses a page size that is not a positive integer', async () => {
    const { pool } = aPoolAnswering({ heads: [], beyond: [] });
    await expect(
      withOrgTransaction(pool, orgId, (transaction) => verifyChain(transaction, { pageSize: 0 }), {
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow(RangeError);
  });
});
