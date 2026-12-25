import { OrgId, ProjectId, UserId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { expect, it } from 'vitest';
import {
  createInMemoryProjectStore,
  createInMemoryRepositoryReader,
  createRecordingTracer,
} from '../testing.ts';
import { createProject } from './create-project.ts';
import { checkRepositoryExport } from './export-repository.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(55));

it('lets a member download a project of their organization once its repository is ready', async () => {
  const projects = createInMemoryProjectStore();
  const tracer = createRecordingTracer();
  const orgId = OrgId.generate(ids);
  const created = await createProject(
    { clock, ids, store: projects, tracer },
    {
      ...{ orgId, createdBy: UserId.generate(ids), name: 'Example', key: 'CREW' },
      ...{ seed: undefined, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
    },
  );
  const projectId = created.ok ? created.value.project.id : ProjectId.generate(ids);
  const check = (inOrg = orgId) =>
    checkRepositoryExport(
      { reader: createInMemoryRepositoryReader(projects), tracer },
      { orgId: inOrg, projectId },
      createManualCancellation().signal,
    );

  expect(await check()).toMatchObject({ ok: false, error: { code: 'RepositoryNotReady' } });
  projects.readyRepositories.add(projectId);
  expect(await check()).toEqual({ ok: true, value: { projectKey: 'CREW' } });
  expect(await check(OrgId.generate(ids))).toMatchObject({
    ok: false,
    error: { code: 'ProjectNotFound' },
  });
});
