import { RunId, type OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextTestCatalogue, testCatalogue } from '../test-support/catalogue.ts';
import { anOrganization, aUser } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction, type TransactionPool } from '../transaction.ts';
import { verifyChain } from './chain-verifier.ts';
import {
  createEventStore,
  type EventStore,
  type NewEvent,
  type ReadEventsOptions,
} from './event-store.ts';
import { checkStorableJson, type JsonValue } from './json.ts';

const clock = createManualClock({ startEpochMs: Date.UTC(2026, 11, 5, 14, 3, 7, 120) });
const ids = createSeededIdGenerator(clock, createSeededRandom(12));
const store = createEventStore({ clock, ids, catalogue: testCatalogue });
/** The next release's store, in which `example.renamed` has a version 2. */
const nextStore = createEventStore({ clock, ids, catalogue: nextTestCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

const options = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(20_000) });

function anEvent(payload: JsonValue = { n: 1 }): NewEvent {
  return {
    type: 'example.recorded',
    version: 1,
    actor: { kind: 'system', component: 'test' },
    traceId,
    payload,
  };
}

/** Appends one event in its own transaction and returns its seq. */
async function appendOne(
  orgId: OrgId,
  event: NewEvent = anEvent(),
  pool: TransactionPool = postgres.app,
  into: EventStore = store,
) {
  return withOrgTransaction(
    pool,
    orgId,
    async (transaction) => {
      const appended = await into.append(transaction, event);
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
      return appended.value;
    },
    options(),
  );
}

async function verify(orgId: OrgId, pageSize?: number) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) => verifyChain(transaction, pageSize === undefined ? {} : { pageSize }),
    options(),
  );
}

describe('appending events', () => {
  it('names an agent by its run, and reads it back', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const actor = { kind: 'agent', runId: RunId.generate(ids) } as const;
    await appendOne(orgId, { type: 'example.recorded', version: 1, actor, traceId, payload: {} });

    const stored = await postgres.owner.query('SELECT actor FROM events WHERE org_id = $1', [
      orgId,
    ]);
    expect(stored.rows).toEqual([{ actor: { kind: 'agent', run_id: actor.runId } }]);
    const [event] = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => store.readEvents(transaction, { afterSeq: 0 }),
      options(),
    );
    expect(event?.actor).toEqual(actor);
  });

  it('stores the envelope, the outbox row and the new head together', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const appended = await appendOne(orgId, {
      type: 'example.recorded',
      version: 1,
      actor: { kind: 'user', userId },
      traceId,
      payload: { ticket_id: 'abc', labels: ['backend'] },
    });

    expect(appended).toMatchObject({ seq: 1, occurredAt: '2026-12-05T14:03:07.120Z' });
    const stored = await postgres.owner.query(
      'SELECT org_id, seq, type, version, occurred_at, actor, trace_id, payload FROM events WHERE id = $1',
      [appended.id],
    );
    expect(stored.rows).toEqual([
      {
        org_id: orgId,
        seq: '1',
        type: 'example.recorded',
        version: 1,
        occurred_at: new Date('2026-12-05T14:03:07.120Z'),
        actor: { kind: 'user', user_id: userId },
        trace_id: traceId,
        payload: { ticket_id: 'abc', labels: ['backend'] },
      },
    ]);
    const outbox = await postgres.owner.query('SELECT org_id FROM outbox WHERE event_id = $1', [
      appended.id,
    ]);
    expect(outbox.rows).toEqual([{ org_id: orgId }]);
    const head = await postgres.owner.query<{ last_seq: string; last_hash: Buffer }>(
      'SELECT last_seq, last_hash FROM org_event_heads WHERE org_id = $1',
      [orgId],
    );
    expect(head.rows[0]?.last_seq).toBe('1');
    expect(head.rows[0]?.last_hash.equals(Buffer.from(appended.hash))).toBe(true);
  });

  it('numbers events 1, 2, 3 and chains each to the one before', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const seqs = [];
    for (let n = 0; n < 3; n += 1) {
      seqs.push((await appendOne(orgId)).seq);
    }
    expect(seqs).toEqual([1, 2, 3]);
    await expect(verify(orgId)).resolves.toMatchObject({ ok: true, value: { seq: 3 } });
  });

  it('keeps a top-level array payload a JSON array', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const appended = await appendOne(orgId, anEvent([1, 'two', { three: 3 }]));
    const stored = await postgres.owner.query('SELECT payload FROM events WHERE id = $1', [
      appended.id,
    ]);
    expect(stored.rows).toEqual([{ payload: [1, 'two', { three: 3 }] }]);
    await expect(verify(orgId)).resolves.toMatchObject({ ok: true });
  });

  it('writes neither the event nor its outbox row when the transaction rolls back', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await appendOne(orgId);
    const rolledBack = withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const appended = await store.append(transaction, anEvent());
        expect(appended.ok).toBe(true);
        throw new Error('the use case failed after appending');
      },
      options(),
    );
    await expect(rolledBack).rejects.toThrow('the use case failed after appending');

    const counts = await postgres.owner.query(
      `SELECT (SELECT count(*) FROM events WHERE org_id = $1) AS events,
              (SELECT count(*) FROM outbox WHERE org_id = $1) AS outbox,
              (SELECT last_seq FROM org_event_heads WHERE org_id = $1) AS last_seq`,
      [orgId],
    );
    expect(counts.rows).toEqual([{ events: '1', outbox: '1', last_seq: '1' }]);
    await expect(appendOne(orgId)).resolves.toMatchObject({ seq: 2 });
  });

  it('keeps seq gapless and the chain valid under 50 concurrent first appends', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const heads = await postgres.owner.query('SELECT 1 FROM org_event_heads WHERE org_id = $1', [
      orgId,
    ]);
    expect(heads.rows).toEqual([]);

    const pool = postgres.appPool(50);
    const appended = await Promise.all(
      Array.from({ length: 50 }, (_, n) => appendOne(orgId, anEvent({ n }), pool)),
    );

    expect(appended.map((event) => event.seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 50 }, (_, n) => n + 1),
    );
    await expect(verify(orgId, 7)).resolves.toMatchObject({ ok: true, value: { seq: 50 } });
  }, 60_000);

  it('stores any payload it accepts so that the chain still verifies, and refuses the rest', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    let expectedSeq = 0;
    await fc.assert(
      fc.asyncProperty(fc.jsonValue({ maxDepth: 4, stringUnit: 'binary' }), async (payload) => {
        const storable = checkStorableJson(payload).ok;
        const result = await withOrgTransaction(
          postgres.app,
          orgId,
          (transaction) => store.append(transaction, anEvent(payload as JsonValue)),
          options(),
        );
        expect(result.ok).toBe(storable);
        if (!result.ok) {
          expect(result.error.code).toBe('InvalidEvent');
          return;
        }
        expectedSeq += 1;
        expect(result.value.seq).toBe(expectedSeq);
        await expect(verify(orgId)).resolves.toMatchObject({
          ok: true,
          value: { seq: expectedSeq },
        });
      }),
      { numRuns: 100 },
    );
    expect(expectedSeq).toBeGreaterThan(0);
  }, 120_000);

  it('refuses U+0000, which jsonb cannot store, and writes nothing', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const result = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => store.append(transaction, anEvent({ title: 'a\u0000b' })),
      options(),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'InvalidEvent', path: 'payload.title' },
    });
    const heads = await postgres.owner.query('SELECT 1 FROM org_event_heads WHERE org_id = $1', [
      orgId,
    ]);
    expect(heads.rows).toEqual([]);
  });
});

describe('readEvents', () => {
  async function readBatch(orgId: OrgId, batch: ReadEventsOptions, from: EventStore = store) {
    return withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => from.readEvents(transaction, batch),
      options(),
    );
  }

  it('upcasts on read, leaving the stored row and the chain as written', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const renamed = await appendOne(orgId, {
      ...anEvent({ name_id: 'n-1' }),
      type: 'example.renamed',
      actor: { kind: 'user', userId },
    });
    await appendOne(orgId, anEvent({ n: 2 }));
    await expect(verify(orgId)).resolves.toMatchObject({ ok: true, value: { seq: 2 } });

    const read = await readBatch(orgId, { afterSeq: 0 }, nextStore);

    expect(read).toEqual([
      {
        id: renamed.id,
        seq: 1,
        type: 'example.renamed',
        version: 2,
        occurredAt: '2026-12-05T14:03:07.120Z',
        actor: { kind: 'user', userId },
        traceId,
        payload: { subject: { id: 'n-1' } },
      },
      expect.objectContaining({ seq: 2, type: 'example.recorded', version: 1, payload: { n: 2 } }),
    ]);
    const stored = await postgres.owner.query(
      'SELECT version, payload FROM events WHERE org_id = $1 AND seq = 1',
      [orgId],
    );
    expect(stored.rows).toEqual([{ version: 1, payload: { name_id: 'n-1' } }]);
    await expect(verify(orgId)).resolves.toMatchObject({ ok: true, value: { seq: 2 } });
  });

  it('returns at most maxReadBatch events, and pages on afterSeq', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    for (let n = 0; n < 5; n += 1) {
      await appendOne(orgId, anEvent({ n }));
    }
    const capped = createEventStore({ clock, ids, catalogue: testCatalogue, maxReadBatch: 2 });
    const seqsOf = async (batch: ReadEventsOptions) =>
      (await readBatch(orgId, batch, capped)).map((event) => event.seq);

    expect(await seqsOf({ afterSeq: 0, limit: 5 })).toEqual([1, 2]);
    expect(await seqsOf({ afterSeq: 0 })).toEqual([1, 2]);
    expect(await seqsOf({ afterSeq: 0, limit: 1 })).toEqual([1]);
    const all: number[] = [];
    for (let page = await seqsOf({ afterSeq: 0 }); page.length > 0;) {
      all.push(...page);
      page = await seqsOf({ afterSeq: page.at(-1) ?? 0 });
    }
    expect(all).toEqual([1, 2, 3, 4, 5]);
  });

  it("reads only the transaction's organization", async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const otherOrgId = await anOrganization(postgres.owner, ids);
    await appendOne(otherOrgId);
    await expect(readBatch(orgId, { afterSeq: 0 })).resolves.toEqual([]);
  });

  it('throws on a stored version this release does not know', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const v2 = { ...anEvent({ subject: { id: 'n-1' } }), type: 'example.renamed', version: 2 };
    await appendOne(orgId, v2, postgres.app, nextStore);
    await expect(readBatch(orgId, { afterSeq: 0 })).rejects.toThrow('Cannot read stored event 1');
  });
});

describe('readEventsPastUnknown', () => {
  const readPast = (orgId: OrgId) =>
    withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => store.readEventsPastUnknown(transaction, { afterSeq: 0 }),
      options(),
    );

  it('marks an event of an unknown version or type, without its payload, and reads on', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const newer = {
      ...nextTestCatalogue,
      'example.of_a_newer_release': testCatalogue['example.recorded'],
    };
    const newerStore = createEventStore({ clock, ids, catalogue: newer });
    const v2 = { ...anEvent({ subject: { id: 'n-1' } }), type: 'example.renamed', version: 2 };
    await appendOne(orgId, anEvent({ n: 1 }));
    await appendOne(orgId, v2, postgres.app, newerStore);
    const unknown = { ...anEvent({ n: 3 }), type: 'example.of_a_newer_release' };
    await appendOne(orgId, unknown, postgres.app, newerStore);
    await appendOne(orgId, anEvent({ n: 4 }));

    const read = await readPast(orgId);
    expect(
      read.map(({ seq, type, version, isUnknown, payload }) => ({
        ...{ seq, type, version, isUnknown, payload },
      })),
    ).toEqual([
      { ...{ seq: 1, type: 'example.recorded', version: 1 }, payload: { n: 1 } },
      { ...{ seq: 2, type: 'example.renamed', version: 2 }, isUnknown: true, payload: {} },
      {
        ...{ seq: 3, type: 'example.of_a_newer_release', version: 1 },
        ...{ isUnknown: true, payload: {} },
      },
      { ...{ seq: 4, type: 'example.recorded', version: 1 }, payload: { n: 4 } },
    ]);
    const strict = withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => store.readEvents(transaction, { afterSeq: 1 }),
      options(),
    );
    await expect(strict).rejects.toThrow('Cannot read stored event 2');
  });
});

describe('lastSeq', () => {
  const lastSeqOf = (orgId: OrgId) =>
    withOrgTransaction(postgres.app, orgId, (transaction) => store.lastSeq(transaction), options());

  it("is 0 before the organization's first event, then its latest seq", async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await expect(lastSeqOf(orgId)).resolves.toBe(0);
    await appendOne(orgId);
    await appendOne(orgId);
    await expect(lastSeqOf(orgId)).resolves.toBe(2);
  });

  it("sees only the transaction's organization", async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const otherOrgId = await anOrganization(postgres.owner, ids);
    await appendOne(otherOrgId);
    await expect(lastSeqOf(orgId)).resolves.toBe(0);
  });
});

describe('stored events cannot be changed by the application', () => {
  let orgId: OrgId;

  beforeAll(async () => {
    orgId = await anOrganization(postgres.owner, ids);
    await appendOne(orgId);
  });

  it.each([
    ['UPDATE', "UPDATE events SET payload = '{}'::jsonb"],
    ['DELETE', 'DELETE FROM events'],
    ['TRUNCATE', 'TRUNCATE events CASCADE'],
  ])('refuses %s', async (_statement, sql) => {
    const attempt = withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => queryRunnerOf(transaction).query(sql, []),
      options(),
    );
    await expect(attempt).rejects.toMatchObject({ code: '42501' });
  });
});

describe('verifyChain', () => {
  async function aChainOf(length: number): Promise<OrgId> {
    const orgId = await anOrganization(postgres.owner, ids);
    for (let n = 0; n < length; n += 1) {
      await appendOne(orgId, anEvent({ n }));
    }
    return orgId;
  }

  it('accepts an organization with no events', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await expect(verify(orgId)).resolves.toEqual({
      ok: true,
      value: { seq: 0, hash: new Uint8Array(32) },
    });
  });

  it('reads the chain in pages', async () => {
    const orgId = await aChainOf(5);
    for (const pageSize of [1, 2, 5, 6]) {
      await expect(verify(orgId, pageSize)).resolves.toMatchObject({ ok: true, value: { seq: 5 } });
    }
  });

  it.each([
    ['its payload', 'payload = \'{"n": 99}\'::jsonb'],
    ['its type', "type = 'ticket.deleted'"],
    ['its time, by one millisecond', "occurred_at = occurred_at + interval '1 millisecond'"],
    ['its actor', `actor = '{"kind": "system", "component": "intruder"}'::jsonb`],
  ])('reports the first broken link when %s is edited', async (_label, assignment) => {
    const orgId = await aChainOf(5);
    // As a superuser, which is the only way past the application role's permissions.
    await postgres.owner.query(`UPDATE events SET ${assignment} WHERE org_id = $1 AND seq = 3`, [
      orgId,
    ]);
    await expect(verify(orgId, 2)).resolves.toMatchObject({
      ok: false,
      error: { code: 'ChainBroken', seq: 3, reason: 'hash-mismatch' },
    });
  });

  it('reports a deleted event as a gap', async () => {
    const orgId = await aChainOf(5);
    const target = 'SELECT id FROM events WHERE org_id = $1 AND seq = 2';
    await postgres.owner.query(`DELETE FROM outbox WHERE event_id IN (${target})`, [orgId]);
    await postgres.owner.query(`DELETE FROM events WHERE id IN (${target})`, [orgId]);
    await expect(verify(orgId)).resolves.toMatchObject({
      ok: false,
      error: { seq: 2, reason: 'seq-gap' },
    });
  });

  it('reports events beyond a head that was moved back', async () => {
    const orgId = await aChainOf(5);
    // Moved back consistently: seq and hash both name event 3, so the walk up to the head passes.
    await postgres.owner.query(
      `UPDATE org_event_heads h SET last_seq = 3, last_hash = e.hash
       FROM events e WHERE e.org_id = h.org_id AND e.seq = 3 AND h.org_id = $1`,
      [orgId],
    );
    await expect(verify(orgId, 2)).resolves.toMatchObject({
      ok: false,
      error: { code: 'ChainBroken', seq: 4, reason: 'head-mismatch' },
    });
  });

  it('reports events whose head row was deleted', async () => {
    const orgId = await aChainOf(2);
    await postgres.owner.query('DELETE FROM org_event_heads WHERE org_id = $1', [orgId]);
    await expect(verify(orgId)).resolves.toMatchObject({
      ok: false,
      error: { seq: 1, reason: 'head-mismatch' },
    });
  });

  it('reports a head row that no longer matches the last event', async () => {
    const orgId = await aChainOf(3);
    await postgres.owner.query('UPDATE org_event_heads SET last_hash = $2 WHERE org_id = $1', [
      orgId,
      Buffer.alloc(32, 9),
    ]);
    await expect(verify(orgId)).resolves.toMatchObject({
      ok: false,
      error: { seq: 3, reason: 'head-mismatch' },
    });
  });
});
