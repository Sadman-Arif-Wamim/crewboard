import {
  parseCommitId,
  summaryFormat,
  type CommitId,
  type ProjectSummary,
} from '@crewboard/domain';
import { ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import {
  anOrganization,
  aProjectSummary,
  aReadyProject,
  aTicket,
  aTicketMerge,
  exampleBaseCommit,
} from '../test-support/seed.ts';
import {
  createProjectSummaryStore,
  staleProjectSummaries,
  type StaleSummary,
} from './summary-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(55));
const signal = AbortSignal.timeout(120_000);

let postgres: TestPostgres;
let store: ReturnType<typeof createProjectSummaryStore>;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  store = createProjectSummaryStore({ pool: postgres.worker });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

function commitOf(letter: string): CommitId {
  const commit = parseCommitId(letter.repeat(40));
  if (!commit.ok) {
    throw new Error('Expected a commit.');
  }
  return commit.value;
}
const [first, second] = [commitOf('a'), commitOf('b')];

const summary = (text: string): ProjectSummary => ({
  tree: {
    ...{ files: 2, hidden: 0, unnamed: 1, isPartial: false },
    folders: [{ path: 'src/naïve "quoted"', files: 2, hidden: 0 }],
  },
  languages: [{ name: 'TypeScript', percent: 100 }],
  ...{ test: { tool: 'pnpm', file: 'package.json' }, install: 'pnpm' },
  pipeline: { source: 'default', testCommands: [['npm', 'test']], isCut: false },
  readme: { kind: 'shown', file: 'README.md', text, isCut: false },
});

async function aProject(): Promise<StaleSummary> {
  const orgId = await anOrganization(postgres.owner, ids);
  return { orgId, projectId: await aReadyProject(postgres.owner, ids, orgId) };
}

const made = (project: StaleSummary, commit: CommitId, text = 'Example') => ({
  ...{ ...project, commit, format: summaryFormat, summary: summary(text) },
  madeAtEpochMs: clock.nowEpochMs(),
});

describe('createProjectSummaryStore', () => {
  it('keeps one summary per project, and answers it as it was saved', async () => {
    const project = await aProject();
    const read = () => store.summaryOf(project.orgId, project.projectId, signal);
    expect(await read()).toEqual({ ok: true, value: undefined });
    expect(await store.versionOf(project.orgId, project.projectId, signal)).toBeUndefined();

    expect(await store.save(made(project, first, 'Line one\n"two" ✓'), undefined, signal)).toBe(
      true,
    );
    expect(await read()).toEqual({
      ok: true,
      value: { commit: first, summary: summary('Line one\n"two" ✓') },
    });
    expect(await store.versionOf(project.orgId, project.projectId, signal)).toEqual({
      ...{ commit: first, format: summaryFormat },
    });
  });

  it('replaces only the version the caller saw', async () => {
    const project = await aProject();
    const version = (commit: CommitId, format = summaryFormat) => ({ commit, format });
    expect(await store.save(made(project, first), undefined, signal)).toBe(true);
    // Each of these saw something else than what is there.
    expect(await store.save(made(project, second), undefined, signal)).toBe(false);
    expect(await store.save(made(project, second), version(second), signal)).toBe(false);
    expect(await store.save(made(project, second), version(first, 2), signal)).toBe(false);
    expect(await store.save(made(project, second), version(first), signal)).toBe(true);
    expect(await store.save(made(project, first), version(first), signal)).toBe(false);
    expect((await store.versionOf(project.orgId, project.projectId, signal))?.commit).toBe(second);
  });

  it('lets one of two that replace the same version win', async () => {
    const project = await aProject();
    const save = () => store.save(made(project, first), undefined, signal);
    expect((await Promise.all([save(), save(), save()])).filter(Boolean)).toHaveLength(1);
  });

  it('counts a summary in another format as none, and still tells its version', async () => {
    const { orgId, projectId } = await aProject();
    await aProjectSummary(postgres.owner, { orgId, projectId, format: summaryFormat + 1 });
    expect(await store.summaryOf(orgId, projectId, signal)).toEqual({ ok: true, value: undefined });
    expect((await store.versionOf(orgId, projectId, signal))?.format).toBe(summaryFormat + 1);
  });

  it('knows no project of another organization', async () => {
    const [mine, theirs] = [await aProject(), await aProject()];
    await store.save(made(theirs, first), undefined, signal);
    expect(await store.summaryOf(mine.orgId, theirs.projectId, signal)).toMatchObject({
      error: { code: 'ProjectNotFound' },
    });
    expect(await store.summaryOf(mine.orgId, ProjectId.generate(ids), signal)).toMatchObject({
      error: { code: 'ProjectNotFound' },
    });
  });
});

describe('staleProjectSummaries', () => {
  /** Every page, as the sweep reads them. */
  async function stale(limit = 100): Promise<ReadonlySet<string>> {
    const found: string[] = [];
    let afterId: ProjectId | undefined;
    for (;;) {
      const page = await staleProjectSummaries(postgres.worker, { afterId, limit }, signal);
      found.push(...page.map(({ projectId }) => projectId));
      afterId = page.at(-1)?.projectId;
      if (afterId === undefined) {
        expect(new Set(found).size).toBe(found.length);
        return new Set(found);
      }
    }
  }

  it('finds the missing, the old and those in an older format, in every organization', async () => {
    const missing = await aProject();
    const current = await aProject();
    const oldFormat = await aProject();
    const newFormat = await aProject();
    const wrong = await aProject();
    await aProjectSummary(postgres.owner, { ...current, commit: exampleBaseCommit });
    await aProjectSummary(postgres.owner, { ...wrong, commit: first });
    // 1 is the first format, so an older one can only be had by raising the current one.
    await aProjectSummary(postgres.owner, { ...newFormat, commit: first, format: 9 });
    await aProjectSummary(postgres.owner, oldFormat);
    const found = await stale(1);
    expect(found).toContain(missing.projectId);
    expect(found).toContain(wrong.projectId);
    expect(found).not.toContain(current.projectId);
    expect(found).not.toContain(newFormat.projectId);
    const inNextRelease = await postgres.worker.query<{ project_id: string }>(
      'SELECT project_id FROM public.crewboard_stale_project_summaries($1, NULL, 1000)',
      [summaryFormat + 1],
    );
    expect(inNextRelease.rows.map((row) => row.project_id)).toContain(oldFormat.projectId);
  });

  it('goes by the last merge of the project, and not by a conflict', async () => {
    const project = await aProject();
    const merged = async (mergeCommit: string | null, minutes: number) => {
      const ticketId = await aTicket(postgres.owner, ids, project);
      const decidedAtEpochMs = clock.nowEpochMs() + minutes * 60_000;
      await aTicketMerge(postgres.owner, ids, {
        ...{ ...project, ticketId, mergeCommit, decidedAtEpochMs },
      });
    };
    await merged(second, 2);
    await merged(first, 1);
    await merged(null, 3);
    await store.save(made(project, first), undefined, signal);
    expect(await stale()).toContain(project.projectId);
    const replaced = { commit: first, format: summaryFormat };
    await store.save(made(project, second), replaced, signal);
    expect(await stale()).not.toContain(project.projectId);
  });

  it('may be asked by the worker’s role alone', async () => {
    await expect(
      staleProjectSummaries(postgres.app, { afterId: undefined, limit: 1 }, signal),
    ).rejects.toThrow('permission denied for function');
  });

  it('finds a project’s last merge through its index', async () => {
    const { orgId, projectId } = await aProject();
    const client = await postgres.owner.connect();
    try {
      await client.query('BEGIN');
      // The tables are nearly empty here, where reading them whole would be cheaper.
      await client.query('SET LOCAL enable_seqscan = off');
      const plan = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT merge_commit FROM ticket_merges
         WHERE org_id = $1 AND project_id = $2 AND outcome = 'merged'
         ORDER BY decided_at DESC, run_id DESC LIMIT 1`,
        [orgId, projectId],
      );
      const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n');
      expect(text).toContain('Index Scan Backward using ticket_merges_last_merged_idx');
      expect(text).not.toContain('Sort');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
