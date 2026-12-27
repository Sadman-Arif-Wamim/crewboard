import {
  createInMemoryIdentityStore,
  createInMemoryProjectStore,
  createInMemorySummaries,
  createRecordingTracer,
} from '@crewboard/app/testing';
import {
  decideCreateProject,
  emptyStartingPoint,
  parseCommitId,
  parseOrganizationName,
  parseProjectKey,
  parseProjectName,
  startSession,
  summaryFormat,
  summaryPipeline,
  testTools,
  type ProjectSummary,
} from '@crewboard/domain';
import { OrgId, PasskeyId, ProjectId, UserId, type Result } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { parsePipelineFile } from '@crewboard/pipeline-spec';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { suggestedPipeline } from './project-summary.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(61);
const ids = createSeededIdGenerator(clock, random);

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

/** A server with one project, and a member of its organization who asks for its summary. */
async function aSetup() {
  const identities = createInMemoryIdentityStore();
  const projects = createInMemoryProjectStore();
  const store = createInMemorySummaries(projects);
  const stageJobs = unavailableStageJobDeps();
  const server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        ...{ clock, ids, identityStore: identities, tracer: createRecordingTracer() },
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: { ...stageJobs, agentTools: { ...stageJobs.agentTools, summaryReader: store } },
      tickets: unavailableTicketDeps(),
    },
  );
  closers.push(() => server.close());
  const [orgId, userId] = [OrgId.generate(ids), UserId.generate(ids)];
  const started = startSession(
    { clock, ids, random },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    ...{ session: started.session, revokedAtEpochMs: null },
  });
  identities.addMembership(orgId, parsed(parseOrganizationName('Example Org')), userId, 'member');
  const decision = decideCreateProject(
    { clock, ids },
    {
      ...{ orgId, createdBy: userId, startingPoint: emptyStartingPoint },
      ...{ key: parsed(parseProjectKey('CREW')), name: parsed(parseProjectName('Example')) },
    },
  );
  await projects.create(decision, '0af7651916cd43dd8448eb211c80319c');
  const projectId = decision.project.id;
  const cookie = `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}`;
  const get = (path: { org?: string; project?: string } = {}, headers = { cookie }) =>
    server.inject({
      method: 'GET',
      url: `/v1/orgs/${path.org ?? orgId}/projects/${path.project ?? projectId}/summary`,
      headers,
    });
  const save = (changes: Partial<ProjectSummary> = {}) => {
    const summary: ProjectSummary = {
      tree: {
        ...{ files: 2, hidden: 0, unnamed: 0, isPartial: false },
        folders: [{ path: 'src', files: 1, hidden: 0 }],
      },
      languages: [{ name: 'TypeScript', percent: 100 }],
      ...{ test: { tool: 'npm', file: 'package.json' }, install: null, readme: null },
      pipeline: summaryPipeline('default', [['npm', 'test']]),
      ...changes,
    };
    const commit = parsed(parseCommitId('a'.repeat(40)));
    store.summaries.set(projectId, { commit, format: summaryFormat, summary });
  };
  return { server, get, save };
}

describe('GET /v1/orgs/{org_id}/projects/{project_id}/summary', () => {
  it('answers what main holds, and has nothing to advise when the commands agree', async () => {
    const { get, save } = await aSetup();
    save();
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      summary: {
        ...{ commit: 'a'.repeat(40), files: 2, readme: null, found_install: null },
        folders: [{ path: 'src/', files: 1, hidden: 0 }],
        found_test: { command: ['npm', 'test'], told_by: 'package.json' },
      },
      test_advice: { kind: 'none', pipeline_file: null },
    });
  });

  it('answers that there is none yet', async () => {
    const { get } = await aSetup();
    expect((await get()).json()).toEqual({
      ...{ summary: null, test_advice: { kind: 'none', pipeline_file: null } },
    });
  });

  it('offers a whole pipeline file only to a project without one', async () => {
    const { get, save } = await aSetup();
    const test = { tool: 'make', file: 'Makefile' } as const;
    save({ test, install: 'npm' });
    const { kind, pipeline_file: file } = (await get()).json<{
      test_advice: { kind: string; pipeline_file: { path: string; text: string } };
    }>().test_advice;
    expect([kind, file.path]).toEqual(['add_pipeline', '.crewboard/pipeline.json']);
    const pipeline = parsed(parsePipelineFile(file.text));
    expect(pipeline.stages.map((stage) => stage.kind)).toEqual([
      'agent',
      'agent',
      'human',
      'merge',
    ]);
    for (const stage of pipeline.stages.filter(({ kind: of }) => of === 'agent')) {
      expect(stage).toMatchObject({ setupCommand: ['npm', 'ci'], testCommand: ['make', 'test'] });
    }

    save({ test, pipeline: summaryPipeline('file', [['npm', 'test']]) });
    expect((await get()).json()).toMatchObject({
      test_advice: { kind: 'pipeline_differs', pipeline_file: null },
    });
    save({ test: null });
    expect((await get()).json()).toMatchObject({
      test_advice: { kind: 'no_tests_found', pipeline_file: null },
    });
    save({ pipeline: { source: 'invalid' } });
    expect((await get()).json()).toMatchObject({
      summary: { pipeline: { source: 'invalid', test_commands: [] } },
      test_advice: { kind: 'invalid_pipeline', pipeline_file: null },
    });
  });

  it('is for the organization’s members, about its own projects', async () => {
    const { get, save } = await aSetup();
    save();
    expect((await get({}, { cookie: '' })).statusCode).toBe(401);
    expect((await get({ org: OrgId.generate(ids) })).statusCode).toBe(403);
    for (const project of [ProjectId.generate(ids), 'example']) {
      const response = await get({ project });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
    }
  });
});

describe('suggestedPipeline', () => {
  it.each(testTools)('is a valid file for %s', (tool) => {
    const text = suggestedPipeline({ test: { tool, file: 'example' }, install: null });
    expect(parsePipelineFile(text).ok).toBe(true);
    expect(text).not.toContain('setup_command');
  });
});
