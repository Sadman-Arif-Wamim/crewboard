import { join, resolve } from 'node:path';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createSeededIdGenerator,
  createManualClock,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { importUploadPath, pathInside, repositoryPath } from './layout.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(5),
);
const root = resolve('example-repos');

describe('repositoryPath', () => {
  it('puts a project’s bare repository under its organization', () => {
    const orgId = OrgId.generate(ids);
    const projectId = ProjectId.generate(ids);
    expect(repositoryPath(root, orgId, projectId)).toBe(join(root, orgId, `${projectId}.git`));
  });
});

describe('importUploadPath', () => {
  it('puts an upload under its organization, away from the repositories', () => {
    const orgId = OrgId.generate(ids);
    expect(importUploadPath(root, orgId, 'example-import')).toBe(
      join(root, '.uploads', orgId, 'example-import.bundle'),
    );
    expect(() => importUploadPath(root, orgId, '../example-import')).toThrow('leave its folder');
  });
});

describe('pathInside', () => {
  it('resolves a path inside its root', () => {
    expect(pathInside(root, 'seeds', 'node-starter')).toBe(join(root, 'seeds', 'node-starter'));
  });

  it.each([[['..']], [['seeds', '..', '..']], [['/elsewhere']], [['.']], [['seeds', '..']]])(
    'refuses %j, which is not inside the root',
    (parts) => {
      expect(() => pathInside(root, ...parts)).toThrow('would leave its folder');
    },
  );
});
