import { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createInMemoryProjectStore,
  createRecordingTracer,
  type InMemoryProjectStore,
  type RecordingTracer,
} from '../testing.ts';
import { createProject } from './create-project.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(42));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let store: InMemoryProjectStore;
let tracer: RecordingTracer;
let orgId: OrgId;
let createdBy: UserId;

beforeEach(() => {
  store = createInMemoryProjectStore();
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  createdBy = UserId.generate(ids);
});

function create(
  input: { name?: string; key?: string; seed?: string | undefined; orgId?: OrgId } = {},
) {
  return createProject(
    { clock, ids, store, tracer },
    {
      orgId: input.orgId ?? orgId,
      createdBy,
      name: input.name ?? 'Example Project',
      key: input.key ?? 'crew',
      seed: input.seed,
      traceId,
    },
  );
}

describe('createProject', () => {
  it('stores the project with its parsed key and name, and returns its event seq', async () => {
    const created = await create({ name: ' Example Project ' });
    expect(created).toEqual({
      ok: true,
      value: {
        project: {
          id: created.ok ? created.value.project.id : undefined,
          orgId,
          key: 'CREW',
          name: 'Example Project',
          startingPoint: { kind: 'empty' },
          createdAtEpochMs: 1_800_000_000_000,
        },
        eventSeq: 1,
      },
    });
    expect(store.projects).toHaveLength(1);
    expect(store.events.get(orgId)).toEqual([{ type: 'ProjectCreated', seq: 1, traceId }]);
  });

  it('records the seed a project starts from', async () => {
    const created = await create({ seed: 'node-starter' });
    expect(created.ok && created.value.project.startingPoint).toEqual({
      kind: 'seed',
      seed: 'node-starter',
    });
    expect(store.projects[0]?.startingPoint).toEqual({ kind: 'seed', seed: 'node-starter' });
  });

  it('refuses a key the organization already uses, in any case, and stores nothing', async () => {
    await create({ key: 'CREW' });
    expect(await create({ key: 'crew', name: 'Another Project' })).toMatchObject({
      ok: false,
      error: { code: 'ProjectKeyTaken' },
    });
    expect(store.projects).toHaveLength(1);
    expect(store.events.get(orgId)).toHaveLength(1);
  });

  it('lets another organization use the same key', async () => {
    await create({ key: 'CREW' });
    expect((await create({ key: 'CREW', orgId: OrgId.generate(ids) })).ok).toBe(true);
  });

  it.each([
    ['name', { name: '' }, 'InvalidName'],
    ['key', { key: '1CREW' }, 'InvalidProjectKey'],
    ['seed', { seed: 'rails-starter' }, 'UnknownSeed'],
  ])('refuses an invalid %s and stores nothing', async (_case, input, code) => {
    expect(await create(input)).toMatchObject({ ok: false, error: { code } });
    expect(store.projects).toEqual([]);
    expect(store.events.size).toBe(0);
  });

  it('runs in an app.createProject span that records an expected failure by its code', async () => {
    await create();
    await create();
    expect(tracer.spans).toEqual([
      { name: 'app.createProject', attributes: {}, exception: undefined, failed: false },
      {
        name: 'app.createProject',
        attributes: { 'crewboard.error.code': 'ProjectKeyTaken' },
        exception: undefined,
        failed: false,
      },
    ]);
  });

  it('marks its span failed when storage throws', async () => {
    const failure = new Error('Example storage failure.');
    store = { ...store, create: () => Promise.reject(failure) };
    await expect(create()).rejects.toBe(failure);
    expect(tracer.spans.at(-1)).toMatchObject({ name: 'app.createProject', failed: true });
  });
});
