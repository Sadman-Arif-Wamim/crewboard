import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkHead,
  checkLinks,
  checkNothingBeyondHead,
  emptyChain,
  eventHash,
  type HashedEnvelope,
  type StoredEvent,
} from './hash-chain.ts';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function anEnvelope(seq: number, overrides: Partial<HashedEnvelope> = {}): HashedEnvelope {
  return {
    id: `01936d8a-5b2c-7c3d-8e4f-${String(seq).padStart(12, '0')}`,
    org_id: '01936d8a-0000-7000-8000-000000000001',
    seq,
    type: 'ticket.created',
    version: 1,
    occurred_at: '2026-12-05T14:03:07.120Z',
    actor: { kind: 'system', component: 'scheduler' },
    trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    payload: { n: seq },
    ...overrides,
  };
}

/** A correctly linked chain of `length` events. */
function aChain(length: number): readonly StoredEvent[] {
  const events: StoredEvent[] = [];
  let previous = emptyChain.hash;
  for (let seq = 1; seq <= length; seq += 1) {
    const envelope = anEnvelope(seq);
    const hash = eventHash(previous, envelope);
    events.push({ envelope, prevHash: previous, hash });
    previous = hash;
  }
  return events;
}

describe('eventHash', () => {
  // Golden values: the hash format is a permanent contract (ADR 0009). If this test fails, the
  // change would break every stored chain; revert it instead of updating the expected values.
  it('hashes the zero hash and the RFC 8785 canonical envelope with SHA-256', () => {
    const envelope: HashedEnvelope = {
      id: '01936d8a-5b2c-7c3d-8e4f-0123456789ab',
      org_id: '01936d8a-0000-7000-8000-000000000001',
      seq: 1,
      type: 'ticket.created',
      version: 1,
      occurred_at: '2026-12-05T14:03:07.120Z',
      actor: { kind: 'user', user_id: '01936d8a-0000-7000-8000-000000000002' },
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      payload: { title_length: 12, labels: ['backend', 'é'], estimate: 0.5 },
    };
    const first = eventHash(emptyChain.hash, envelope);
    expect(hex(first)).toBe('f5fd9e4e46c117959f716090cc5f995772cf973f45b36753bb6ea554951a8f11');
    expect(hex(eventHash(first, { ...envelope, seq: 2 }))).toBe(
      'c1ce28df62fac946de0c2437d7b375410a873864902855062c73831a31f7d1dd',
    );
  });

  it('starts every chain from 32 zero bytes', () => {
    expect(emptyChain).toEqual({ seq: 0, hash: new Uint8Array(32) });
  });
});

describe('checkLinks', () => {
  it('accepts a correctly linked chain and returns where it ends', () => {
    const events = aChain(5);
    const last = events.at(-1);
    expect(checkLinks(emptyChain, events)).toEqual({
      ok: true,
      value: { seq: 5, hash: last?.hash },
    });
  });

  it('continues a chain from a page boundary', () => {
    const events = aChain(6);
    const firstPage = checkLinks(emptyChain, events.slice(0, 3));
    expect(firstPage.ok).toBe(true);
    if (firstPage.ok) {
      expect(checkLinks(firstPage.value, events.slice(3)).ok).toBe(true);
    }
  });

  it('accepts an empty page', () => {
    expect(checkLinks(emptyChain, [])).toEqual({ ok: true, value: emptyChain });
  });

  it('reports a missing event at the missing seq', () => {
    const events = aChain(4);
    const result = checkLinks(emptyChain, [...events.slice(0, 2), ...events.slice(3)]);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'ChainBroken', seq: 3, reason: 'seq-gap' },
    });
  });

  it('reports an event that does not point at its predecessor', () => {
    const events = [...aChain(3)];
    const third = events[2];
    if (third === undefined) {
      throw new Error('The chain is too short.');
    }
    events[2] = { ...third, prevHash: new Uint8Array(32).fill(7) };
    expect(checkLinks(emptyChain, events)).toMatchObject({
      ok: false,
      error: { seq: 3, reason: 'prev-hash-mismatch' },
    });
  });

  it('reports the first changed event, whichever envelope field changed', () => {
    const changes: readonly ((envelope: HashedEnvelope) => HashedEnvelope)[] = [
      (e) => ({ ...e, id: '01936d8a-5b2c-7c3d-8e4f-ffffffffffff' }),
      (e) => ({ ...e, org_id: '01936d8a-0000-7000-8000-000000000009' }),
      (e) => ({ ...e, type: 'ticket.deleted' }),
      (e) => ({ ...e, version: 2 }),
      (e) => ({ ...e, occurred_at: '2026-12-05T14:03:07.121Z' }),
      (e) => ({ ...e, actor: { kind: 'system', component: 'intruder' } }),
      (e) => ({ ...e, trace_id: '00000000000000000000000000000001' }),
      (e) => ({ ...e, payload: { n: -1 } }),
    ];
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 0, max: changes.length - 1 }),
        (seq, changeIndex) => {
          const events = [...aChain(8)];
          const target = events[seq - 1];
          const change = changes[changeIndex];
          if (target === undefined || change === undefined) {
            throw new Error('Out of range.');
          }
          events[seq - 1] = { ...target, envelope: change(target.envelope) };
          expect(checkLinks(emptyChain, events)).toMatchObject({
            ok: false,
            error: { seq, reason: 'hash-mismatch' },
          });
        },
      ),
    );
  });

  it('reports a rewritten event at the next link when its hash was recomputed too', () => {
    const events = [...aChain(3)];
    const second = events[1];
    if (second === undefined) {
      throw new Error('The chain is too short.');
    }
    const envelope = { ...second.envelope, payload: { n: 99 } };
    events[1] = { ...second, envelope, hash: eventHash(second.prevHash, envelope) };
    expect(checkLinks(emptyChain, events)).toMatchObject({
      ok: false,
      error: { seq: 3, reason: 'prev-hash-mismatch' },
    });
  });
});

describe('checkHead', () => {
  const events = aChain(3);
  const end = { seq: 3, hash: events.at(-1)?.hash ?? new Uint8Array(32) };

  it('accepts a head that records the end of the chain', () => {
    expect(checkHead(end, end)).toEqual({ ok: true, value: end });
  });

  it('accepts no head and no events', () => {
    expect(checkHead(emptyChain, undefined)).toEqual({ ok: true, value: emptyChain });
  });

  it('reports events with no head row', () => {
    expect(checkHead(end, undefined)).toMatchObject({
      ok: false,
      error: { seq: 1, reason: 'head-mismatch' },
    });
  });

  it('reports a head that is ahead of the events, at the first missing seq', () => {
    expect(checkHead(end, { seq: 5, hash: end.hash })).toMatchObject({
      ok: false,
      error: { seq: 4, reason: 'head-mismatch' },
    });
  });

  it('reports a head whose hash differs from the last event', () => {
    expect(checkHead(end, { seq: 3, hash: new Uint8Array(32).fill(1) })).toMatchObject({
      ok: false,
      error: { seq: 3, reason: 'head-mismatch' },
    });
  });
});

describe('checkNothingBeyondHead', () => {
  it('accepts a chain with nothing beyond its head', () => {
    expect(checkNothingBeyondHead(undefined, 3)).toEqual({ ok: true, value: undefined });
  });

  it('accepts an event the head now covers, appended while the verifier ran', () => {
    expect(checkNothingBeyondHead(4, 4)).toEqual({ ok: true, value: undefined });
    expect(checkNothingBeyondHead(4, 9)).toEqual({ ok: true, value: undefined });
  });

  it('reports the first event beyond the current head', () => {
    expect(checkNothingBeyondHead(4, 3)).toMatchObject({
      ok: false,
      error: { code: 'ChainBroken', seq: 4, reason: 'head-mismatch' },
    });
  });

  it('reports events when there is no head at all', () => {
    expect(checkNothingBeyondHead(1, 0)).toMatchObject({
      ok: false,
      error: { seq: 1, reason: 'head-mismatch' },
    });
  });
});
