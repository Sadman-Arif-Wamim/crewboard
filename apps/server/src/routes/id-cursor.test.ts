import { ProjectId, TicketId, type IdKind } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { idCursor, parseIdCursor, parseSeqCursor, seqCursor } from './id-cursor.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(3),
);

const kinds: readonly (readonly [string, IdKind<string>])[] = [
  ['project', ProjectId],
  ['ticket', TicketId],
];

describe.each(kinds)('%s cursors', (_name, kind) => {
  it('read back the ID they were made from', () => {
    const id = kind.generate(ids);
    expect(parseIdCursor(kind, idCursor(id))).toEqual({ ok: true, value: id });
  });

  it('are URL-safe without escaping', () => {
    expect(idCursor(kind.generate(ids))).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ['empty', () => ''],
    ['with characters outside base64url', () => `${idCursor(kind.generate(ids))}!`],
    ['padded', () => `${idCursor(kind.generate(ids))}=`],
    ['of another version', () => Buffer.from(`v2:${kind.generate(ids)}`).toString('base64url')],
    [
      'naming an uppercase ID',
      () => Buffer.from(`v1:${kind.generate(ids).toUpperCase()}`).toString('base64url'),
    ],
    ['naming something that is not an ID', () => idCursor('not-an-id')],
  ])('refuse a cursor %s', (_case, cursor) => {
    expect(parseIdCursor(kind, cursor())).toMatchObject({
      ok: false,
      error: { code: 'InvalidCursor' },
    });
  });
});

describe('the cursor form', () => {
  it('is base64url of v1: and the ID, so project cursors already handed out still read', () => {
    const projectId = ProjectId.generate(ids);
    expect(idCursor(projectId)).toBe(Buffer.from(`v1:${projectId}`).toString('base64url'));
  });
});

describe('history cursors', () => {
  it.each([1, 42, Number.MAX_SAFE_INTEGER])('read back the seq %d they were made from', (seq) => {
    expect(parseSeqCursor(seqCursor(seq))).toEqual({ ok: true, value: seq });
  });

  it('are base64url of v1: and the seq, the form of every cursor', () => {
    expect(seqCursor(42)).toBe(Buffer.from('v1:42').toString('base64url'));
  });

  it.each([
    ['empty', ''],
    ['of seq 0', Buffer.from('v1:0').toString('base64url')],
    ['with a leading zero', Buffer.from('v1:042').toString('base64url')],
    ['negative', Buffer.from('v1:-1').toString('base64url')],
    ['with a fraction', Buffer.from('v1:1.5').toString('base64url')],
    ['beyond a safe integer', Buffer.from('v1:9007199254740993').toString('base64url')],
    ['of another version', Buffer.from('v2:42').toString('base64url')],
    ['naming an ID', idCursor('0193a000-0000-7000-8000-000000000001')],
    ['padded', `${seqCursor(42)}=`],
    ['with characters outside base64url', `${seqCursor(42)}!`],
  ])('refuse a cursor %s', (_case, cursor) => {
    expect(parseSeqCursor(cursor)).toMatchObject({ ok: false, error: { code: 'InvalidCursor' } });
  });
});
