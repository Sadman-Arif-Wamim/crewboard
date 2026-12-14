import { ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { parseProjectCursor, projectCursor } from './project-cursor.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(3),
);

describe('project cursors', () => {
  it('read back the project they were made from', () => {
    const projectId = ProjectId.generate(ids);
    expect(parseProjectCursor(projectCursor(projectId))).toEqual({ ok: true, value: projectId });
  });

  it('are URL-safe without escaping', () => {
    expect(projectCursor(ProjectId.generate(ids))).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ['empty', ''],
    ['with characters outside base64url', `${projectCursor(ProjectId.generate(ids))}!`],
    ['padded', `${projectCursor(ProjectId.generate(ids))}=`],
    ['of another version', Buffer.from(`v2:${ProjectId.generate(ids)}`).toString('base64url')],
    [
      'naming an uppercase ID',
      Buffer.from(`v1:${ProjectId.generate(ids).toUpperCase()}`).toString('base64url'),
    ],
  ])('refuse a cursor %s', (_case, cursor) => {
    expect(parseProjectCursor(cursor)).toMatchObject({
      ok: false,
      error: { code: 'InvalidCursor' },
    });
  });
});
