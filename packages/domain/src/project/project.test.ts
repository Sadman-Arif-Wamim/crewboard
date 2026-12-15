import { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { maxNameLength } from '../identity/names.ts';
import {
  decideCreateProject,
  maxProjectKeyLength,
  parseProjectKey,
  parseProjectName,
  type ProjectKey,
  type ProjectName,
} from './project.ts';
import { emptyStartingPoint, type StartingPoint } from './starting-point.ts';

const seeded: StartingPoint = { kind: 'seed', seed: 'node-starter' };

const invalidKey = {
  ok: false,
  error: {
    code: 'InvalidProjectKey',
    message: 'The project key must be 2 to 10 letters and digits, starting with a letter.',
  },
};

describe('parseProjectKey', () => {
  it.each([
    ['CREW', 'CREW'],
    ['crew', 'CREW'],
    ['  Crew2 ', 'CREW2'],
    ['AB', 'AB'],
    ['A123456789', 'A123456789'],
  ])('accepts %j as %j', (input, key) => {
    expect(parseProjectKey(input)).toEqual({ ok: true, value: key });
  });

  it.each([
    ['empty', ''],
    ['one character', 'C'],
    ['too long', 'A'.repeat(maxProjectKeyLength + 1)],
    ['starting with a digit', '1CREW'],
    ['holding a dash', 'CR-EW'],
    ['holding a space', 'CR EW'],
    ['holding an underscore', 'CR_EW'],
    ['holding a letter outside ASCII', 'CRÉW'],
    ['holding a letter that uppercases to two', 'straße'],
  ])('refuses a key %s', (_case, input) => {
    expect(parseProjectKey(input)).toEqual(invalidKey);
  });
});

describe('parseProjectName', () => {
  it('accepts a name and trims the space around it', () => {
    expect(parseProjectName('  Example Project ')).toEqual({ ok: true, value: 'Example Project' });
  });

  it.each([
    ['blank', ' '],
    ['too long', 'a'.repeat(maxNameLength + 1)],
    ['holding a tab', 'tab\there'],
  ])('refuses a name that is %s, naming the project name', (_case, input) => {
    expect(parseProjectName(input)).toEqual({
      ok: false,
      error: {
        code: 'InvalidName',
        message: `The project name must be 1 to ${String(maxNameLength)} characters, without control characters.`,
        field: 'projectName',
      },
    });
  });
});

describe('decideCreateProject', () => {
  it('creates the project now with its starting point, and records who created it by ID only', () => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    const ids = createSeededIdGenerator(clock, createSeededRandom(42));
    const orgId = OrgId.generate(ids);
    const createdBy = UserId.generate(ids);
    const name = parseProjectName('Example Project');
    const key = parseProjectKey('CREW');
    if (!name.ok || !key.ok) {
      throw new Error('Expected a valid name and key.');
    }

    const decision = decideCreateProject(
      { clock, ids },
      { orgId, key: key.value, name: name.value, startingPoint: seeded, createdBy },
    );

    expect(decision.project).toEqual({
      id: decision.project.id,
      orgId,
      key: 'CREW' as ProjectKey,
      name: 'Example Project' as ProjectName,
      startingPoint: seeded,
      createdAtEpochMs: 1_800_000_000_000,
    });
    expect(decision.event).toEqual({
      type: 'ProjectCreated',
      version: 1,
      occurredAtEpochMs: 1_800_000_000_000,
      payload: { orgId, projectId: decision.project.id, createdBy },
    });
  });

  it('gives each project a new ID', () => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    const ids = createSeededIdGenerator(clock, createSeededRandom(42));
    const key = parseProjectKey('CREW');
    const name = parseProjectName('Example Project');
    if (!name.ok || !key.ok) {
      throw new Error('Expected a valid name and key.');
    }
    const input = {
      orgId: OrgId.generate(ids),
      key: key.value,
      name: name.value,
      startingPoint: emptyStartingPoint,
      createdBy: UserId.generate(ids),
    };
    const first = decideCreateProject({ clock, ids }, input);
    const second = decideCreateProject({ clock, ids }, input);
    expect(first.project.id).not.toBe(second.project.id);
  });
});
