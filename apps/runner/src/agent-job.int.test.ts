// A job's whole run against real git and the simulated agent over stdio, with the API faked: the
// scripted files appear in the workspace, the work is committed as crewboard and pushed as the
// run's branch, and the test command decides between succeeded and failed.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultRoleLimits,
  parseCommitId,
  simulatedEngine,
  type ProgressEntry,
} from '@crewboard/domain';
import { createGit, type Git } from '@crewboard/git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  builtInAgentCommand,
  runAgentJob,
  type AgentJobDeps,
  type AgentWorkspace,
  type BranchPush,
} from './agent-job.ts';
import type { ClaimedJob } from './api.ts';
import { createEngineSet } from './engines.ts';
import { allowlistedEnvironment } from './programs.ts';
import { machinePlace } from './sandbox/place.ts';
import { claimedContract } from './test-support/contract.ts';

const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
/** Shaped like a token, and no token. */
const exampleToken = 'eyExampleHeader.eyExamplePayload.example-signature-that-signs-nothing';
const branch = 'crewboard/example-ticket/example-run';

let root: string;
let workspace: AgentWorkspace;
let baseCommit: string;
let sentProgress: ProgressEntry[];
let pushedBundles: string[];

const retry = {
  max_attempts: 1,
  initial_interval_seconds: 1,
  backoff_coefficient: 1,
  max_interval_seconds: 1,
};

/**
 * A pipeline whose one agent stage runs `script` with Node as its test command, and `setup`, if
 * given, as its setup command.
 */
function pipelineTesting(script: string, stage = 'build', setup?: string) {
  return JSON.stringify({
    version: 1,
    stages: [
      {
        name: stage,
        kind: 'agent',
        timeout_minutes: 5,
        retry,
        test_command: [process.execPath, '-e', script],
        ...(setup === undefined ? {} : { setup_command: [process.execPath, '-e', setup] }),
      },
      { name: 'review', kind: 'human', timeout_minutes: 60 },
      { name: 'merge', kind: 'merge', timeout_minutes: 5, retry },
    ],
  });
}

/** A checkout like the runner's: a worktree of a cache repository, on the run's branch. */
async function aWorkspace(files: Readonly<Record<string, string>>): Promise<AgentWorkspace> {
  const source = join(root, 'source');
  await git.run(['init', '--quiet', '--initial-branch=main', source], { signal });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(source, path, '..'), { recursive: true });
    await writeFile(join(source, path), content);
  }
  await git.run(['-C', source, 'add', '--all'], { signal });
  await git.run(['-C', source, 'commit', '--quiet', '-m', 'base'], { signal });
  baseCommit = (await git.run(['-C', source, 'rev-parse', 'HEAD'], { signal })).trim();
  const cache = join(root, 'cache.git');
  await git.run(['clone', '--quiet', '--bare', source, cache], { signal });
  const path = join(root, 'workspace');
  await git.run(
    [`--git-dir=${cache}`, 'worktree', 'add', '--quiet', '-B', branch, path, baseCommit],
    { signal },
  );
  const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'], { signal, cwd: path })).trim();
  const pipelineCommit = parseCommitId(baseCommit);
  if (!pipelineCommit.ok) {
    throw new Error(pipelineCommit.error.message);
  }
  return { path, branch, gitDir, pipelineCommit: pipelineCommit.value };
}

function aJob(): ClaimedJob {
  return {
    id: 'example-job',
    projectId: 'example-project',
    ticketId: 'example-ticket',
    briefId: null,
    runId: 'example-run',
    stage: 'build',
    attempt: 1,
    engine: 'sim',
    contract: claimedContract('builder'),
    baseCommit,
    baseRunId: null,
    fencingToken: 1,
    leaseDurationMs: 30_000,
    limits: defaultRoleLimits.builder,
    baseTestsPassed: false,
    traceparent: null,
  };
}

function deps(
  options: {
    description?: string;
    named?: { readonly key?: string; readonly title: string };
    push?: (path: string) => Promise<BranchPush>;
  } = {},
): AgentJobDeps {
  return {
    api: {
      ticketOf: () =>
        Promise.resolve({
          kind: 'ticket',
          ticket: {
            ...(options.named ?? { title: 'Add a greeting' }),
            description: options.description ?? 'script: add-greeting',
            lane: 'backend',
            notes: null,
          },
        }),
      capabilityOf: () =>
        Promise.resolve({
          kind: 'capability',
          token: exampleToken,
          expiresAt: '2027-01-15T08:00:00.000Z',
        }),
      sendProgress: (_job, entries) => {
        sentProgress.push(...entries);
        return Promise.resolve('stored');
      },
      pushBranch:
        options.push === undefined
          ? async (_job, path) => {
              pushedBundles.push(await readFile(path, 'latin1'));
              const tip = await git.run(['rev-parse', `refs/heads/${branch}`], {
                signal,
                env: { GIT_DIR: workspace.gitDir },
              });
              return { kind: 'pushed', commit: tip.trim() };
            }
          : (_job, path) => options.push?.(path) ?? Promise.reject(new Error('unreachable')),
    },
    toolsUrl: 'http://127.0.0.1:9/v1/orgs/example/mcp',
    git,
    engines: createEngineSet([
      {
        name: simulatedEngine,
        command: [...builtInAgentCommand(), '--seed', '5'],
        env: allowlistedEnvironment(process.env),
        builtIn: true,
        ...{ secrets: [], keys: [] },
        allowHosts: [],
      },
    ]),
    place: machinePlace({ host: process.env, unsafe: true }),
    startTimeoutMs: 20_000,
    silenceTimeoutMs: 20_000,
    tests: { env: allowlistedEnvironment(process.env), timeoutMs: 20_000 },
    setup: { allowHosts: [], timeoutMs: 20_000 },
    bundlePathOf: () => join(root, 'branch.bundle'),
    log: { info: () => undefined, warn: () => undefined },
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-agent-job-int-'));
  sentProgress = [];
  pushedBundles = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('runAgentJob with the simulated agent', () => {
  it('writes the scripted file, commits and pushes it, and succeeds when the test passes', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting(
        'require("node:fs").accessSync("src/greeting.js"); console.log("greeting found")',
      ),
    });

    const run = await runAgentJob(deps(), aJob(), workspace, signal);

    expect(await readFile(join(workspace.path, 'src', 'greeting.js'), 'utf8')).toContain(
      'Hello, ${name}!',
    );
    expect(run).toMatchObject({
      kind: 'finished',
      result: {
        outcome: 'succeeded',
        change: { diff: { filesChanged: 1, insertions: 3, deletions: 0 } },
        test: { status: 'passed', outputTail: 'greeting found\n' },
      },
    });
    expect(pushedBundles).toHaveLength(1);
    expect(pushedBundles[0]).toContain(`refs/heads/${branch}`);
    expect(sentProgress.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['thought', 'message', 'tool_call']),
    );
  }, 60_000);

  it.each([
    [
      'the ticket’s key and title',
      { key: 'EXAMPLE-12', title: 'Add a greeting' },
      'EXAMPLE-12: Add a greeting',
    ],
    [
      'a title that looks like an option and a trailer on that one line',
      { key: 'EXAMPLE-12', title: '--amend\nCrewboard-Run: another-run' },
      'EXAMPLE-12: --amend Crewboard-Run: another-run',
    ],
    [
      'the ticket’s ID when an older server sends no key',
      { title: 'Add a greeting' },
      'crewboard: build for ticket example-ticket',
    ],
  ])(
    'commits the work under %s',
    async (_what, named, subject) => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting('process.exit(0)'),
      });
      const run = await runAgentJob(deps({ named }), aJob(), workspace, signal);
      expect(run).toMatchObject({ kind: 'finished', result: { outcome: 'succeeded' } });
      const shown = async (format: string) =>
        (
          await git.run(['log', '-1', `--format=${format}`, `refs/heads/${branch}`], {
            signal,
            env: { GIT_DIR: workspace.gitDir },
          })
        ).trim();
      expect(await shown('%s')).toBe(subject);
      expect(await shown('%(trailers:only,unfold)')).toBe(
        'Crewboard-Ticket: example-ticket\nCrewboard-Run: example-run',
      );
    },
    60_000,
  );

  it('fails as tests_failed, with the pushed change, when the test fails', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting('process.exit(1)'),
    });
    const run = await runAgentJob(deps(), aJob(), workspace, signal);
    expect(run).toMatchObject({
      kind: 'finished',
      result: {
        outcome: 'failed',
        reason: 'tests_failed',
        change: { diff: { filesChanged: 1 } },
        test: { status: 'failed', exitCode: 1 },
      },
    });
    expect(pushedBundles).toHaveLength(1);
  }, 60_000);

  it('keeps the run’s token out of the test output it reports', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting(`console.log("found ${exampleToken}")`),
    });
    const run = await runAgentJob(deps(), aJob(), workspace, signal);
    expect(run).toMatchObject({
      kind: 'finished',
      result: { test: { status: 'passed', outputTail: 'found [redacted]\n' } },
    });
  }, 60_000);

  it('fails as empty_change when the agent’s work changes nothing', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting('process.exit(0)'),
      'src/greeting.js': 'export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n',
    });
    const run = await runAgentJob(deps(), aJob(), workspace, signal);
    expect(run).toMatchObject({
      kind: 'finished',
      result: { outcome: 'failed', reason: 'empty_change', change: null, test: null },
    });
    expect(pushedBundles).toEqual([]);
  }, 60_000);

  it('lets a QA stage that changes nothing pass or fail by its test alone', async () => {
    const greeting = 'export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n';
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting(
        'process.exit(require("node:fs").existsSync("broken") ? 3 : 0)',
        'qa',
      ),
      // Ignored, so the test sees it and the run commits nothing.
      '.gitignore': 'broken\n',
      'src/greeting.js': greeting,
    });
    const job = { ...aJob(), stage: 'qa' };
    expect(await runAgentJob(deps(), job, workspace, signal)).toMatchObject({
      kind: 'finished',
      result: { outcome: 'succeeded', change: null, test: { status: 'passed' } },
    });
    await writeFile(join(workspace.path, 'broken'), '');
    expect(await runAgentJob(deps(), job, workspace, signal)).toMatchObject({
      kind: 'finished',
      result: { reason: 'tests_failed', change: null, test: { status: 'failed', exitCode: 3 } },
    });
    expect(pushedBundles).toEqual([]);
  }, 60_000);

  describe('a check whose tests fail on work that it did not change', () => {
    /** Fails until it has run `failures` times, and whenever it finds what an earlier run left. */
    const testFailing = (failures: number) =>
      [
        'const fs = require("node:fs");',
        'if (fs.existsSync("left-over")) { console.log("not clean"); process.exit(9); }',
        'fs.writeFileSync("left-over", ""); fs.appendFileSync("src/greeting.js", "// changed");',
        'fs.appendFileSync("../runs", "x"); const run = fs.readFileSync("../runs", "utf8").length;',
        `console.log("run " + run); process.exit(run <= ${String(failures)} ? 3 : 0);`,
      ].join(' ');
    const check = async (failures: number, baseTestsPassed: boolean) => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting(testFailing(failures), 'qa'),
        '.gitignore': 'left-over\n',
        'src/greeting.js': 'export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n',
      });
      const job = { ...aJob(), stage: 'qa', baseTestsPassed };
      return runAgentJob(deps(), job, workspace, signal);
    };
    const failure = (n: number) => ({
      ...{ status: 'failed', exitCode: 3, outputTail: `run ${String(n)}\n` },
    });

    it('passes when a second run from clean files does, and keeps both outputs', async () => {
      expect(await check(1, true)).toMatchObject({
        result: {
          ...{ outcome: 'succeeded', change: null, firstTest: failure(1) },
          test: { status: 'passed', outputTail: 'run 2\n' },
        },
      });
    }, 60_000);

    it('fails when the second run does too', async () => {
      expect(await check(2, true)).toMatchObject({
        result: { reason: 'tests_failed', firstTest: failure(1), test: failure(2) },
      });
    }, 60_000);

    it('fails at once when the tests had not passed on that commit', async () => {
      const run = await check(1, false);
      expect(run).toMatchObject({ result: { reason: 'tests_failed', test: failure(1) } });
      expect(run).not.toHaveProperty('result.firstTest');
    }, 60_000);
  });

  describe('with a setup command', () => {
    /** Counts its runs beside the workspace, and fails from the run `failsFrom` on. */
    const settingUp = (failsFrom = 99) =>
      [
        'const fs = require("node:fs"); fs.appendFileSync("../setups", "x");',
        'const run = fs.readFileSync("../setups", "utf8").length;',
        'fs.mkdirSync("node_modules"); fs.writeFileSync("node_modules/example", String(run));',
        `if (run >= ${String(failsFrom)}) { console.log("no package"); process.exit(4); }`,
      ].join(' ');
    /** Passes only beside a fresh setup, whose number it prints. */
    const testing =
      'const fs = require("node:fs"); console.log(fs.readFileSync("node_modules/example", "utf8")); fs.writeFileSync("node_modules/left", ""); ';
    const setups = () => readFile(join(root, 'setups'), 'utf8').then((text) => text.length);

    it('sets up before the agent and again before the tests, and commits none of it', async () => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting(testing, 'build', settingUp()),
      });
      const run = await runAgentJob(deps(), aJob(), workspace, signal);
      expect(run).toMatchObject({
        result: {
          ...{ outcome: 'succeeded', setup: { status: 'passed' } },
          // The greeting alone, though nothing ignores node_modules.
          change: { diff: { filesChanged: 1, insertions: 3, deletions: 0 } },
          test: { status: 'passed', outputTail: '2\n' },
        },
      });
      expect(await setups()).toBe(2);
    }, 60_000);

    it('starts no agent and asks for no token when the first setup fails', async () => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting(testing, 'build', settingUp(1)),
      });
      const never = () => Promise.reject(new Error('Nothing may be asked for.'));
      const base = deps();
      const api = { ...base.api, ticketOf: never, capabilityOf: never };
      const run = await runAgentJob({ ...base, api }, aJob(), workspace, signal);
      expect(run).toMatchObject({
        kind: 'finished',
        result: {
          ...{ reason: 'setup_failed', change: null, test: null },
          setup: { status: 'failed', exitCode: 4, outputTail: 'no package\n' },
        },
      });
      expect(sentProgress).toEqual([]);
    }, 60_000);

    it('fails on the pushed change when that cannot be set up, running no test', async () => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting(testing, 'build', settingUp(2)),
      });
      const run = await runAgentJob(deps(), aJob(), workspace, signal);
      expect(run).toMatchObject({
        result: {
          ...{ reason: 'setup_failed_on_change', change: { diff: { filesChanged: 1 } } },
          ...{ test: null, setup: { status: 'failed', exitCode: 4 } },
        },
      });
      expect(pushedBundles).toHaveLength(1);
    }, 60_000);

    const checking = async (failsFrom?: number) => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting(
          `${testing} process.exit(fs.readFileSync("../setups", "utf8").length < 3 ? 3 : 0)`,
          ...(['qa', settingUp(failsFrom)] as const),
        ),
        'src/greeting.js': 'export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n',
      });
      const job = { ...aJob(), stage: 'qa', baseTestsPassed: true };
      return runAgentJob(deps(), job, workspace, signal);
    };

    it('sets up once more for a check’s second run of its tests', async () => {
      expect(await checking()).toMatchObject({
        result: {
          ...{ outcome: 'succeeded', change: null },
          firstTest: { status: 'failed', exitCode: 3, outputTail: '2\n' },
          test: { status: 'passed', outputTail: '3\n' },
        },
      });
    }, 60_000);

    it('keeps the first answer of the tests when that setup fails', async () => {
      const run = await checking(3);
      expect(run).toMatchObject({
        result: {
          ...{ reason: 'tests_failed', setup: { status: 'passed' } },
          test: { exitCode: 3, outputTail: '2\n' },
        },
      });
      expect(run).not.toHaveProperty('result.firstTest');
    }, 60_000);

    it('says the setup of a check that changed nothing failed on unchanged work', async () => {
      expect(await checking(2)).toMatchObject({
        result: { reason: 'setup_failed', change: null, test: null },
      });
    }, 60_000);

    it('runs none on a runner with no sandbox', async () => {
      workspace = await aWorkspace({
        '.crewboard/pipeline.json': pipelineTesting(testing, 'build', settingUp()),
      });
      const place = machinePlace({ host: process.env, unsafe: false });
      const run = await runAgentJob({ ...deps(), place }, aJob(), workspace, signal);
      expect(run).toMatchObject({ result: { reason: 'engine_unavailable' } });
      await expect(setups()).rejects.toThrow('ENOENT');
    }, 60_000);
  });

  it('fails as agent_stopped when the agent refuses, pushing nothing', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting('process.exit(0)'),
    });
    const run = await runAgentJob(
      deps({ description: 'script: refuse' }),
      aJob(),
      workspace,
      signal,
    );
    expect(run).toMatchObject({ kind: 'finished', result: { reason: 'agent_stopped' } });
    expect(pushedBundles).toEqual([]);
  }, 60_000);

  it('fails as branch_too_large when the server will not take the branch’s size', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting('process.exit(0)'),
    });
    const run = await runAgentJob(
      deps({ push: () => Promise.resolve({ kind: 'too-large' }) }),
      aJob(),
      workspace,
      signal,
    );
    expect(run).toMatchObject({
      kind: 'finished',
      result: { reason: 'branch_too_large', change: null },
    });
  }, 60_000);

  it('runs no agent and no tests on a runner with no sandbox, when the stage has tests', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting('process.exit(0)'),
    });
    const place = machinePlace({ host: process.env, unsafe: false });
    const run = await runAgentJob({ ...deps(), place }, aJob(), workspace, signal);
    expect(run).toMatchObject({
      kind: 'finished',
      result: {
        reason: 'engine_unavailable',
        message: expect.stringContaining('no sandbox') as string,
      },
    });
    expect(sentProgress).toEqual([]);
  }, 60_000);

  it('notes in the run’s progress each nested repository it removes', async () => {
    workspace = await aWorkspace({
      '.crewboard/pipeline.json': pipelineTesting('process.exit(0)'),
    });
    await mkdir(join(workspace.path, 'sub', '.git'), { recursive: true });
    const run = await runAgentJob(deps(), aJob(), workspace, signal);
    expect(run).toMatchObject({ kind: 'finished', result: { outcome: 'succeeded' } });
    expect(sentProgress).toContainEqual({
      ...{ kind: 'permission', title: 'Keep a nested repository: sub/.git', tool: 'other' },
      ...{ decision: 'refused', reason: 'path_not_allowed' },
    });
  }, 60_000);

  it('never runs another engine in place of one it does not offer', async () => {
    workspace = await aWorkspace({ 'README.md': 'Example\n' });
    const run = await runAgentJob(deps(), { ...aJob(), engine: 'alt-sim' }, workspace, signal);
    expect(run).toMatchObject({ kind: 'finished', result: { reason: 'engine_unavailable' } });
    expect(sentProgress).toEqual([]);
  }, 60_000);

  it('fails a job whose stage the pipeline at the base commit cannot run', async () => {
    workspace = await aWorkspace({ 'README.md': 'Example\n' });
    const run = await runAgentJob(deps(), { ...aJob(), stage: 'review' }, workspace, signal);
    expect(run).toMatchObject({ kind: 'finished', result: { reason: 'stage_not_runnable' } });
  }, 60_000);
});
