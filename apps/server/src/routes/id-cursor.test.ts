import { ProjectId, TicketId, type IdKind } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { idCursor, parseIdCursor } from './id-cursor.ts';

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
