import type { Project } from '@crewboard/domain';
import { OrgId, UserId, type ProjectId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createInMemoryProjectReader,
  createInMemoryProjectStore,
  createRecordingTracer,
  type InMemoryProjectStore,
  type RecordingTracer,
} from '../testing.ts';
import { maxPageSize } from '../paging.ts';
import { createProject } from './create-project.ts';
import { listProjects } from './list-projects.ts';
import type { ProjectReader } from './ports.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(7));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
/** A caller's signal that never aborts. */
const { signal } = createManualCancellation();

let store: InMemoryProjectStore;
let reader: ProjectReader;
let tracer: RecordingTracer;
let orgId: OrgId;

beforeEach(() => {
  store = createInMemoryProjectStore();
  reader = createInMemoryProjectReader(store);
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
});

async function someProjects(count: number, inOrg: OrgId = orgId): Promise<readonly Project[]> {
  const created: Project[] = [];
  for (let index = 0; index < count; index += 1) {
    const result = await createProject(
      { clock, ids, store, tracer: createRecordingTracer() },
      {
        orgId: inOrg,
        createdBy: UserId.generate(ids),
        name: `Example Project ${String(index)}`,
        key: `P${String(index)}`,
        seed: undefined,
        traceId,
      },
    );
    if (!result.ok) {
      throw new Error('Expected the project to be created.');
    }
    created.push(result.value.project);
  }
  // Projects made in the same millisecond have random IDs, so id order is the order to expect.
  return created.toSorted((left, right) => (left.id < right.id ? -1 : 1));
}

function list(input: { afterId?: ProjectId | undefined; limit?: number } = {}) {
  return listProjects(
    { reader, tracer },
    { orgId, afterId: input.afterId, limit: input.limit ?? 2 },
    signal,
  );
}

describe('listProjects', () => {
  it('returns the first page in id order, with where the next one starts', async () => {
    const projects = await someProjects(3);
    const page = await list();
    expect(page).toEqual({
      projects: projects.slice(0, 2),
      nextAfterId: projects[1]?.id,
      readyRepositories: new Set(),
      latestImports: new Map(),
      eventSeq: 3,
    });
  });

  it('says which of the page’s projects have a ready repository, and no others', async () => {
    const [first, second, third] = await someProjects(3);
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('Expected three projects.');
    }
    store.readyRepositories.add(first.id);
    store.readyRepositories.add(third.id);
    const page = await list();
    expect(page.projects).toEqual([first, second]);
    expect(page.readyRepositories).toEqual(new Set([first.id]));
  });

  it('ends the last page without a next one, even when it is exactly full', async () => {
    const projects = await someProjects(4);
    const page = await list({ afterId: projects[1]?.id });
    expect(page).toEqual({
      projects: projects.slice(2),
      readyRepositories: new Set(),
      latestImports: new Map(),
      eventSeq: 4,
    });
    expect(page).not.toHaveProperty('nextAfterId');
  });

  it('visits every project exactly once by following the pages', async () => {
    const projects = await someProjects(5);
    const seen: Project[] = [];
    let next: { afterId?: ProjectId } = {};
    for (;;) {
      const page = await list(next);
      seen.push(...page.projects);
      if (page.nextAfterId === undefined) {
        break;
      }
      next = { afterId: page.nextAfterId };
    }
    expect(seen).toEqual(projects);
  });

  it('returns an empty page at the log position 0 for an organization with nothing yet', async () => {
    await expect(list()).resolves.toEqual({
      projects: [],
      readyRepositories: new Set(),
      latestImports: new Map(),
      eventSeq: 0,
    });
  });

  it('shows only the organization’s own projects', async () => {
    const other = OrgId.generate(ids);
    await someProjects(2, other);
    const own = await someProjects(1);
    await expect(list({ limit: 10 })).resolves.toEqual({
      projects: own,
      readyRepositories: new Set(),
      latestImports: new Map(),
      eventSeq: 1,
    });
  });

  it('accepts the largest page size', async () => {
    await someProjects(1);
    const page = await list({ limit: maxPageSize });
    expect(page.projects).toHaveLength(1);
  });

  it.each([0, -1, 1.5, maxPageSize + 1])(
    'refuses a page size of %d as a bug in the caller',
    async (limit) => {
      await expect(list({ limit })).rejects.toThrow(RangeError);
    },
  );

  it('runs in an app.listProjects span', async () => {
    await list();
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.listProjects']);
  });

  it('rejects when its signal has aborted', async () => {
    const reason = new Error('the request ended');
    const cancellation = createManualCancellation();
    cancellation.cancel(reason);
    await expect(
      listProjects(
        { reader, tracer },
        { orgId, afterId: undefined, limit: 2 },
        cancellation.signal,
      ),
    ).rejects.toBe(reason);
    expect(tracer.spans[0]?.failed).toBe(true);
  });
});
