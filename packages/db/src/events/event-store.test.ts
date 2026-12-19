import { eventCatalogue } from '@crewboard/domain';
import { OrgId, UserId, type IdGenerator } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { nextTestCatalogue, testCatalogue } from '../test-support/catalogue.ts';
import type { OrgTransaction } from '../transaction.ts';
import { createEventStore, type NewEvent } from './event-store.ts';

// Invalid events are refused before the store touches the database, so these tests need none.
// Appending valid events is covered against real Postgres in event-store.int.test.ts.

const clock = createManualClock({ startEpochMs: 1_796_000_000_000 });
const ids: IdGenerator = createSeededIdGenerator(clock, createSeededRandom(8));
const store = createEventStore({ clock, ids, catalogue: testCatalogue });

function parsed<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test ID.');
  }
  return result.value;
}

const orgId = parsed(OrgId.parse('01936d8a-0000-7000-8000-000000000001'));
const userId = parsed(UserId.parse('01936d8a-0000-7000-8000-000000000002'));
// Safe: validation fails before the store looks the transaction up, so it is never used.
const unusedTransaction = { orgId } as OrgTransaction;

function anEvent(overrides: Partial<NewEvent> = {}): NewEvent {
  return {
    type: 'example.recorded',
    version: 1,
    actor: { kind: 'user', userId },
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    payload: { ticket_id: '01936d8a-0000-7000-8000-000000000003' },
    ...overrides,
  };
}

describe('the event store refuses invalid events', () => {
  it.each([
    ['an empty type', { type: '' }, 'type'],
    ['an uppercase type', { type: 'Ticket.Created' }, 'type'],
    ['a type with spaces', { type: 'ticket created' }, 'type'],
    ['a type with a trailing dot', { type: 'ticket.' }, 'type'],
    ['a type over 100 characters', { type: `t${'a'.repeat(100)}` }, 'type'],
    ['version 0', { version: 0 }, 'version'],
    ['a fractional version', { version: 1.5 }, 'version'],
    ['a version past 32 bits', { version: 2 ** 31 }, 'version'],
    ['an uppercase trace ID', { traceId: '4BF92F3577B34DA6A3CE929D0E0E4736' }, 'traceId'],
    ['a short trace ID', { traceId: '4bf92f35' }, 'traceId'],
    ['the all-zero trace ID', { traceId: '0'.repeat(32) }, 'traceId'],
    [
      'a system actor with a bad name',
      { actor: { kind: 'system', component: 'Bad Name' } },
      'actor.component',
    ],
    ['U+0000 in the payload', { payload: { title: 'a\u0000b' } }, 'payload.title'],
    ['a lone surrogate in the payload', { payload: ['\ud800'] }, 'payload[0]'],
    ['a type not in the catalogue', { type: 'ticket.created' }, 'type'],
    ['a type named after an inherited property', { type: 'constructor' }, 'type'],
    ['a version past the latest', { version: 2 }, 'version'],
    [
      'a payload that fails its schema',
      { type: 'example.renamed', payload: { name_id: 7 } },
      'payload.name_id',
    ],
    [
      'a payload with an unknown key',
      { type: 'example.renamed', payload: { name_id: 'a', title: 'Example' } },
      'payload',
    ],
  ] as const)('refuses %s', async (_label, overrides, path) => {
    const result = await store.append(unusedTransaction, anEvent(overrides));
    expect(result).toMatchObject({ ok: false, error: { code: 'InvalidEvent', path } });
  });

  it('names the field and the reason in the message', async () => {
    const result = await store.append(unusedTransaction, anEvent({ payload: { title: '\u0000' } }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toBe(
        'Cannot append the event: payload.title contains U+0000, which Postgres jsonb cannot store.',
      );
    }
  });

  it('asks for the latest version when given an older one', async () => {
    const newer = createEventStore({ clock, ids, catalogue: nextTestCatalogue });
    const result = await newer.append(
      unusedTransaction,
      anEvent({ type: 'example.renamed', payload: { name_id: 'a' } }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { path: 'version', reason: 'must be the latest version, 2' },
    });
  });

  it('accepts type names made of words, dots and underscores', async () => {
    // Valid, so the store goes on to look the transaction up, which this fake cannot satisfy.
    await expect(
      store.append(unusedTransaction, anEvent({ type: 'example_item.added' })),
    ).rejects.toThrow('was not created by withOrgTransaction');
  });
});

describe('readEvents refuses a bad batch before reading', () => {
  it.each([
    ['a negative afterSeq', { afterSeq: -1 }],
    ['a fractional afterSeq', { afterSeq: 1.5 }],
    ['a limit of 0', { afterSeq: 0, limit: 0 }],
    ['a fractional limit', { afterSeq: 0, limit: 2.5 }],
  ])('throws on %s', async (_label, options) => {
    await expect(store.readEvents(unusedTransaction, options)).rejects.toThrow(RangeError);
  });

  it.each([0, -1, 1.5])('refuses a maxReadBatch of %d', (maxReadBatch) => {
    expect(() => createEventStore({ clock, ids, catalogue: testCatalogue, maxReadBatch })).toThrow(
      RangeError,
    );
  });
});

describe('traceparentFor', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;
  const storeWith = (current: string | undefined) => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    return createEventStore({
      clock,
      ids: createSeededIdGenerator(clock, createSeededRandom(39)),
      catalogue: eventCatalogue,
      traceparent: () => current,
    });
  };

  it('answers the active span’s context only for its own trace', () => {
    expect(storeWith(traceparent).traceparentFor(traceId)).toBe(traceparent);
    expect(storeWith(traceparent).traceparentFor('0af7651916cd43dd8448eb211c80319c')).toBeNull();
    expect(storeWith(undefined).traceparentFor(traceId)).toBeNull();
  });
});
