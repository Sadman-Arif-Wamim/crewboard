import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { decideRepositoryReady, parseCommitId } from './repository.ts';

const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';

describe('parseCommitId', () => {
  it('accepts 40 lowercase hexadecimal digits', () => {
    expect(parseCommitId(commit)).toEqual({ ok: true, value: commit });
  });

  it.each([
    ['uppercase', commit.toUpperCase()],
    ['too short', commit.slice(1)],
    ['too long', `${commit}0`],
    ['a SHA-256 object ID', `${commit}${commit.slice(0, 24)}`],
    ['not hexadecimal', `${commit.slice(1)}g`],
    ['a line break after it', `${commit}\n`],
    ['empty', ''],
  ])('refuses one %s', (_name, input) => {
    expect(parseCommitId(input)).toEqual({
      ok: false,
      error: {
        code: 'InvalidCommitId',
        message: 'A commit ID is 40 lowercase hexadecimal digits.',
      },
    });
  });
});

describe('decideRepositoryReady', () => {
  it('records the repository as ready now, with an event that holds IDs only', () => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    const ids = createSeededIdGenerator(clock, createSeededRandom(42));
    const orgId = OrgId.generate(ids);
    const projectId = ProjectId.generate(ids);
    const initialCommit = parseCommitId(commit);
    if (!initialCommit.ok) {
      throw new Error('Expected a valid commit ID.');
    }

    const decision = decideRepositoryReady(
      { clock },
      { orgId, projectId, initialCommit: initialCommit.value },
    );

    expect(decision).toEqual({
      repository: {
        orgId,
        projectId,
        initialCommit: commit,
        readyAtEpochMs: 1_800_000_000_000,
      },
      event: {
        type: 'RepositoryReady',
        version: 1,
        occurredAtEpochMs: 1_800_000_000_000,
        payload: { orgId, projectId, initialCommit: commit },
      },
    });
  });
});
