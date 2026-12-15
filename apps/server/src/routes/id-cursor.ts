import { err, ok, type DomainError, type IdKind, type Result } from '@crewboard/kernel';

/** A `cursor` query parameter that no page of this list returned. */
export type InvalidCursor = DomainError<'InvalidCursor'>;

const invalidCursor: InvalidCursor = {
  code: 'InvalidCursor',
  message: 'The cursor is not one this list returned. Send next_cursor unchanged, or leave it out.',
};

// Opaque to clients (ADR 0024). Every list ordered by ID uses this form, so a cursor holds the
// last ID of its page; a ticket's history, ordered by seq, holds the last seq. The version lets
// a later sort order change what a cursor holds while cursors already handed out are still
// read, or refused, deliberately.
const version = 'v1:';

function encode(position: string): string {
  return Buffer.from(`${version}${position}`, 'utf8').toString('base64url');
}

/** What a cursor holds after its version, or undefined if it has no known version. */
function decode(cursor: string): string | undefined {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  return decoded.startsWith(version) ? decoded.slice(version.length) : undefined;
}

/** The cursor of the page that starts after `afterId`. */
export function idCursor(afterId: string): string {
  return encode(afterId);
}

/** The ID, of the list's own kind, that a cursor's page starts after. */
export function parseIdCursor<Id extends string>(
  kind: IdKind<Id>,
  cursor: string,
): Result<Id, InvalidCursor> {
  const position = decode(cursor);
  if (position === undefined) {
    return err(invalidCursor);
  }
  const afterId = kind.parse(position);
  // Node's decoder skips characters outside the alphabet, so only an exact round trip counts.
  return afterId.ok && idCursor(afterId.value) === cursor ? ok(afterId.value) : err(invalidCursor);
}

/** The cursor of the page of older events, those before `beforeSeq`. */
export function seqCursor(beforeSeq: number): string {
  return encode(String(beforeSeq));
}

/** The seq a history cursor's page holds the events before: a whole number from 1, in digits. */
export function parseSeqCursor(cursor: string): Result<number, InvalidCursor> {
  const position = decode(cursor);
  if (position === undefined || !/^[1-9]\d{0,15}$/.test(position)) {
    return err(invalidCursor);
  }
  const beforeSeq = Number(position);
  return Number.isSafeInteger(beforeSeq) && seqCursor(beforeSeq) === cursor
    ? ok(beforeSeq)
    : err(invalidCursor);
}
