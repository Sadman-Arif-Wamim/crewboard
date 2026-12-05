import { createHash } from 'node:crypto';
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { canonicalJson, type JsonValue } from './json.ts';

/**
 * The part of an event the hash covers: every envelope field of ADR 0010, with the names and
 * forms below. `occurred_at` is ISO 8601 in UTC with milliseconds, `2026-12-05T14:03:07.120Z`.
 * This shape is part of the hash contract (ADR 0009): never change it.
 */
export interface HashedEnvelope {
  readonly id: string;
  readonly org_id: string;
  readonly seq: number;
  readonly type: string;
  readonly version: number;
  readonly occurred_at: string;
  readonly actor: JsonValue;
  readonly trace_id: string;
  readonly payload: JsonValue;
}

/** Where a chain ends: the last sequence number and its hash. */
export interface ChainPosition {
  readonly seq: number;
  readonly hash: Uint8Array;
}

/** The empty chain. The first event's previous hash is 32 zero bytes. */
export const emptyChain: ChainPosition = { seq: 0, hash: new Uint8Array(32) };

/** `SHA-256(previous hash || RFC 8785 canonical JSON of the envelope, as UTF-8)`. */
export function eventHash(previousHash: Uint8Array, envelope: HashedEnvelope): Uint8Array {
  return createHash('sha256')
    .update(previousHash)
    .update(canonicalJson({ ...envelope }), 'utf8')
    .digest();
}

/** An event as it was stored: its envelope and the two hashes that link it into the chain. */
export interface StoredEvent {
  readonly envelope: HashedEnvelope;
  readonly prevHash: Uint8Array;
  readonly hash: Uint8Array;
}

/** Why a link is broken. */
export type BrokenLinkReason =
  /** A sequence number is missing or out of order. */
  | 'seq-gap'
  /** An event does not point at the hash of the event before it. */
  | 'prev-hash-mismatch'
  /** An event's stored hash is not the hash of its contents. */
  | 'hash-mismatch'
  /** The head row does not match the last event. */
  | 'head-mismatch';

/** The first place an organization's chain fails to verify. */
export interface ChainBroken extends DomainError<'ChainBroken'> {
  /** The sequence number of the first broken link. */
  readonly seq: number;
  readonly reason: BrokenLinkReason;
}

function broken(seq: number, reason: BrokenLinkReason, detail: string): ChainBroken {
  return {
    code: 'ChainBroken',
    message: `The event chain is broken at seq ${String(seq)}: ${detail}`,
    seq,
    reason,
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

/**
 * Checks that `events`, in order, continue the chain from `start`: each sequence number follows
 * the last, points at the previous hash, and hashes to its stored hash. Returns the new end of
 * the chain, or the first broken link.
 */
export function checkLinks(
  start: ChainPosition,
  events: readonly StoredEvent[],
): Result<ChainPosition, ChainBroken> {
  let position = start;
  for (const event of events) {
    const expectedSeq = position.seq + 1;
    if (event.envelope.seq !== expectedSeq) {
      return err(
        broken(
          expectedSeq,
          'seq-gap',
          `expected seq ${String(expectedSeq)}, found ${String(event.envelope.seq)}.`,
        ),
      );
    }
    if (!sameBytes(event.prevHash, position.hash)) {
      return err(
        broken(expectedSeq, 'prev-hash-mismatch', 'it does not point at the previous event.'),
      );
    }
    const recomputed = eventHash(position.hash, event.envelope);
    if (!sameBytes(recomputed, event.hash)) {
      return err(
        broken(expectedSeq, 'hash-mismatch', 'its contents do not match its stored hash.'),
      );
    }
    position = { seq: expectedSeq, hash: event.hash };
  }
  return ok(position);
}

/** Checks that the head row, if any, records exactly where the verified chain ends. */
export function checkHead(
  end: ChainPosition,
  head: ChainPosition | undefined,
): Result<ChainPosition, ChainBroken> {
  const recorded = head ?? emptyChain;
  if (recorded.seq !== end.seq) {
    return err(
      broken(
        Math.min(recorded.seq, end.seq) + 1,
        'head-mismatch',
        `the head records seq ${String(recorded.seq)}, but the events end at seq ${String(end.seq)}.`,
      ),
    );
  }
  if (!sameBytes(recorded.hash, end.hash)) {
    return err(broken(end.seq, 'head-mismatch', 'the head hash differs from the last event.'));
  }
  return ok(end);
}

/**
 * Checks that no event lies beyond the head. `firstSeqBeyond` is the first stored event after
 * the verified end of the chain; `headSeqNow` is the head's seq, read after that event was
 * found. An event the head now covers was appended while the verifier ran, which is not a
 * break; one beyond even the current head means the head was moved back or deleted.
 */
export function checkNothingBeyondHead(
  firstSeqBeyond: number | undefined,
  headSeqNow: number,
): Result<void, ChainBroken> {
  if (firstSeqBeyond === undefined || firstSeqBeyond <= headSeqNow) {
    return ok(undefined);
  }
  return err(
    broken(
      firstSeqBeyond,
      'head-mismatch',
      `the event lies beyond the head, which records seq ${String(headSeqNow)}.`,
    ),
  );
}
