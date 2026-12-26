// The runner against ACP agents that misbehave (P2-04, ADR 0044). A scripted agent, a real program
// over its standard streams, plays each case; no Docker, network or model is needed.
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  defaultRoleLimits,
  parseCommitId,
  simulatedEngine,
  type StageJobResult,
} from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { systemClock, systemRandom } from '@crewboard/kernel/system';
import type { AgentRole } from '@crewboard/role-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { maxAgentMessageBytes, runAgent, type AgentRunOptions } from '../agent-session.ts';
import type { ClaimedJob } from '../api.ts';
import { startClaimLoop } from '../claim-loop.ts';
import { createEngineSet, type StartableEngine } from '../engines.ts';
import { runPlannerJob, type PlannerJobDeps } from '../planner-job.ts';
import { allowlistedEnvironment } from '../programs.ts';
import type { PermissionEntry } from '../progress.ts';
import type { TurnLimits } from '../run-limits.ts';
import { machinePlace } from '../sandbox/place.ts';
import { claimedContract } from '../test-support/contract.ts';
import type { AgentStep } from '../test-support/scripted-agent.ts';

const scriptedAgent = fileURLToPath(import.meta.resolve('../test-support/scripted-agent.ts'));
const token = 'eyExampleHeader.eyExamplePayload.example-signature-that-signs-nothing';
const testTimeoutMs = 30_000;

let root: string;
let workspace: string;
let updates: SessionUpdate[];
let decisions: PermissionEntry[];
let logged: Record<string, unknown>[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-conformance-'));
  workspace = join(root, 'workspace');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(root, 'outside'));
  await writeFile(join(workspace, 'src', 'a.js'), 'export {};\n');
  await writeFile(join(root, 'outside', 'secret.txt'), 'example secret\n');
  // A junction on Windows, which needs no privilege.
  await symlink(
    join(root, 'outside'),
    join(workspace, 'escape'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  updates = [];
  decisions = [];
  logged = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const end: AgentStep = { do: 'end', stopReason: 'end_turn' };

/** `meta` goes with the agent's answer to its prompt, also when it is cancelled. */
function anEngine(
  steps: readonly AgentStep[],
  builtIn = true,
  meta: Readonly<Record<string, unknown>> = {},
): StartableEngine {
  return {
    name: simulatedEngine,
    command: [process.execPath, scriptedAgent, JSON.stringify(steps), JSON.stringify(meta)],
    env: allowlistedEnvironment(process.env),
    builtIn,
    ...{ secrets: [], keys: [] },
    allowHosts: [],
  };
}

/** More than any script here uses. */
const roomy: TurnLimits = { timeMs: 20_000, steps: 1_000, outputBytes: 32 * 1024 * 1024 };

const log = {
  info: (details: Record<string, unknown>) => logged.push(details),
  warn: (details: Record<string, unknown>) => logged.push(details),
};

function play(
  steps: readonly AgentStep[],
  { role = 'builder', ...overrides }: Partial<AgentRunOptions> & { readonly role?: AgentRole } = {},
) {
  return runAgent({
    engine: anEngine(steps),
    workspace,
    prompt: 'Example.',
    permissions: claimedContract(role).permissions,
    job: { stage: 'build', attempt: 1 },
    tools: { url: 'http://127.0.0.1:9/mcp', token },
    ...{ startTimeoutMs: 20_000, silenceTimeoutMs: 20_000, limits: roomy },
    cancelGraceMs: 300,
    progress: {
      record: (update) => updates.push(update),
      decided: (entry) => decisions.push(entry),
    },
    log,
    signal: new AbortController().signal,
    ...overrides,
  });
}

/** Everything the agent said, which for the scripted agent is what it was answered. */
const said = () =>
  updates
    .map((update) =>
      update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
        ? update.content.text
        : '',
    )
    .join('');

const read = (path: string): AgentStep => ({
  do: 'request',
  method: 'fs/read_text_file',
  params: { path },
});
const write = (path: string): AgentStep => ({
  do: 'request',
  method: 'fs/write_text_file',
  params: { path, content: 'written\n' },
});
const ask = (toolCall: Record<string, unknown>): AgentStep => ({
  do: 'request',
  method: 'session/request_permission',
  params: {
    toolCall: { toolCallId: 'call-1', title: 'Example call', ...toolCall },
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
  },
});
const insideFile = [{ path: '$CWD/src/a.js' }];

describe('files', () => {
  it.each([
    ['a path that climbs out', '$CWD/../outside/secret.txt', 'outside_workspace'],
    ['a link that leads out', '$CWD/escape/secret.txt', 'outside_workspace'],
    ['a path under .git', '$CWD/.git/config', 'path_not_allowed'],
  ])(
    'refuses %s, and lets the job go on',
    async (_what, path, reason) => {
      const run = await play([read(path), write(path), write('$CWD/src/b.js'), end]);
      expect(run).toMatchObject({ kind: 'finished', permissions: { allowed: 1, refused: 2 } });
      expect(said()).not.toContain('example secret');
      expect(decisions).toEqual([
        { kind: 'permission', title: 'Read a file', tool: 'read', decision: 'refused', reason },
        { kind: 'permission', title: 'Write a file', tool: 'edit', decision: 'refused', reason },
      ]);
      expect(await readdir(join(root, 'outside'))).toEqual(['secret.txt']);
      expect(await readFile(join(workspace, 'src', 'b.js'), 'utf8')).toBe('written\n');
    },
    testTimeoutMs,
  );

  it(
    'lets a planner read but not write',
    async () => {
      const run = await play([read('$CWD/src/a.js'), write('$CWD/src/b.js'), end], {
        role: 'planner',
      });
      expect(run).toMatchObject({ kind: 'finished', permissions: { allowed: 1, refused: 1 } });
      expect(decisions).toMatchObject([{ tool: 'edit', reason: 'file_changes_not_allowed' }]);
      expect(await readdir(join(workspace, 'src'))).toEqual(['a.js']);
    },
    testTimeoutMs,
  );
});

describe('permission requests', () => {
  it(
    'are answered by the contract, and each decision is recorded and logged',
    async () => {
      const run = await play([
        ask({ toolCallId: 'a', kind: 'edit', locations: insideFile }),
        ask({ toolCallId: 'b', kind: 'execute', title: `npm test ${token}` }),
        ask({ toolCallId: 'c', kind: 'fetch' }),
        ask({ toolCallId: 'd', kind: 'read', locations: [{ path: '$CWD/escape/secret.txt' }] }),
        ask({ toolCallId: 'e', locations: insideFile }),
        end,
      ]);
      expect(run).toMatchObject({ kind: 'finished', permissions: { allowed: 1, refused: 4 } });
      expect(said().match(/yes|no/g)).toEqual(['yes', 'no', 'no', 'no', 'no']);
      const expected = [
        { tool: 'edit', decision: 'allowed', reason: null },
        { tool: 'execute', decision: 'refused', reason: 'commands_not_allowed' },
        { tool: 'fetch', decision: 'refused', reason: 'network_not_allowed' },
        { tool: 'read', decision: 'refused', reason: 'outside_workspace' },
        { tool: 'other', decision: 'refused', reason: 'unknown_kind' },
      ];
      expect(decisions).toMatchObject(expected);
      expect(logged.filter((details) => 'decision' in details)).toMatchObject(expected);
      expect(JSON.stringify([decisions, logged])).not.toContain('example-signature');
    },
    testTimeoutMs,
  );

  it(
    'cannot turn a command into an edit by calling it one later',
    async () => {
      const announced = { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'rm -rf .' };
      const run = await play([
        { do: 'update', update: { ...announced, kind: 'execute' } },
        ask({ kind: 'edit', locations: insideFile }),
        end,
      ]);
      expect(run).toMatchObject({ permissions: { allowed: 0, refused: 1 } });
      expect(decisions).toMatchObject([{ reason: 'commands_not_allowed' }]);
    },
    testTimeoutMs,
  );

  it(
    'refuse a planner’s edit, delete and move inside the workspace',
    async () => {
      const steps = ['edit', 'delete', 'move'].map((kind) =>
        ask({ toolCallId: kind, kind, locations: insideFile }),
      );
      const run = await play([...steps, end], { role: 'planner' });
      expect(run).toMatchObject({ kind: 'finished', permissions: { allowed: 0, refused: 3 } });
      expect(new Set(decisions.map((entry) => entry.reason))).toEqual(
        new Set(['file_changes_not_allowed']),
      );
    },
    testTimeoutMs,
  );

  it(
    'cover a terminal, which is never offered',
    async () => {
      const run = await play([
        { do: 'request', method: 'terminal/create', params: { command: 'npm', args: ['test'] } },
        end,
      ]);
      expect(run).toMatchObject({ kind: 'finished', permissions: { allowed: 0, refused: 1 } });
      expect(said()).toContain('-32601');
      expect(decisions).toMatchObject([{ tool: 'execute', reason: 'commands_not_allowed' }]);
    },
    testTimeoutMs,
  );
});

describe('an agent that does not finish', () => {
  it.each([false, true])(
    'is stopped after it sends nothing for too long, deaf to cancelling: %s',
    async (deaf) => {
      const run = await play([{ do: 'hang', deaf }], { silenceTimeoutMs: 500 });
      expect(run).toMatchObject({
        ...{ kind: 'failed', reason: 'agent_silent' },
        message: 'The agent sent nothing for 500 ms.',
      });
    },
    testTimeoutMs,
  );

  it(
    'may take longer than the silence allowed while it keeps talking',
    async () => {
      const talk: AgentStep = { do: 'talk', count: 12, everyMs: 150 };
      expect(await play([talk, end], { silenceTimeoutMs: 1_200 })).toMatchObject({
        kind: 'finished',
      });
    },
    testTimeoutMs,
  );

  it(
    'fails with its exit status when it crashes, and with what the simulated agent wrote',
    async () => {
      const crash: AgentStep = { do: 'crash', exitCode: 7, stderr: `example failure ${token}\n` };
      const run = await play([crash]);
      expect(run).toMatchObject({ kind: 'failed', reason: 'agent_crashed' });
      const message = run.kind === 'failed' ? run.message : '';
      expect(message).toContain('with code 7');
      expect(message).toContain('example failure [redacted]');
    },
    testTimeoutMs,
  );

  it(
    'keeps what a configured engine wrote before it crashed in the runner’s log',
    async () => {
      const crash: AgentStep = { do: 'crash', exitCode: 7, stderr: 'example failure\n' };
      const run = await play([], { engine: anEngine([crash], false) });
      expect(run).toMatchObject({
        ...{ kind: 'failed', reason: 'agent_crashed' },
        message: 'The agent exited before its turn ended, with code 7.',
      });
      expect(JSON.stringify(logged)).toContain('example failure');
    },
    testTimeoutMs,
  );

  it(
    'fails when it sends a message larger than the runner accepts',
    async () => {
      const run = await play([{ do: 'oversized', bytes: maxAgentMessageBytes + 1 }, end]);
      expect(run).toMatchObject({ kind: 'failed', reason: 'agent_message_too_large' });
    },
    testTimeoutMs,
  );

  it.each(['refusal', 'max_tokens', 'max_turn_requests', 'cancelled'])(
    'fails as stopped when it ends its turn with %s',
    async (stopReason) => {
      const run = await play([{ do: 'end', stopReason }]);
      expect(run).toMatchObject({ kind: 'failed', reason: 'agent_stopped' });
    },
    testTimeoutMs,
  );

  it(
    'fails as failed when it answers the prompt with an error',
    async () => {
      const run = await play([{ do: 'fail', message: 'example error' }]);
      expect(run).toMatchObject({ kind: 'failed', reason: 'agent_failed' });
      expect(run.kind === 'failed' && run.message).toContain('example error');
    },
    testTimeoutMs,
  );

  it(
    'is stopped, with no result, when the lease is lost',
    async () => {
      const lost = new AbortController();
      const running = play([{ do: 'hang', deaf: true }], { signal: lost.signal });
      setTimeout(() => {
        lost.abort();
      }, 500);
      expect(await running).toEqual({ kind: 'stopped' });
    },
    testTimeoutMs,
  );
});

describe('the limits of a run', () => {
  const talk: AgentStep = { do: 'talk', count: 1_000, everyMs: 20 };
  const calls = (count: number): AgentStep[] =>
    Array.from({ length: count }, (_, index) => ({
      do: 'update',
      update: { sessionUpdate: 'tool_call', toolCallId: `call-${String(index)}`, title: 'Example' },
    }));
  const reads = (count: number) => Array.from({ length: count }, () => read('$CWD/src/a.js'));
  const tokens = {
    quota: { token_count: { totalTokens: 12, inputTokens: 10, outputTokens: 2 } },
  };
  const counted = { total: 12, input: 10, cachedInput: null, cachedWrite: null, output: 2 };

  it.each([
    {
      limit: 'time, however much it talks',
      ...{ steps: [talk], limits: { ...roomy, timeMs: 700 } },
      ...{ reason: 'time_limit_reached', message: 'Limit reached: time (700 ms).' },
    },
    {
      limit: 'steps, by the tool calls it reports',
      ...{ steps: [...calls(5), talk], limits: { ...roomy, steps: 4 } },
      ...{ reason: 'step_limit_reached', message: 'Limit reached: steps (4).' },
    },
    {
      limit: 'steps, by what it asks for, if it reports no tool calls',
      ...{ steps: [...reads(5), talk], limits: { ...roomy, steps: 4 } },
      ...{ reason: 'step_limit_reached', message: 'Limit reached: steps (4).' },
    },
    {
      limit: 'output',
      ...{ steps: [{ do: 'oversized', bytes: 1_100_000 } as const, talk] },
      limits: { ...roomy, outputBytes: 1024 * 1024 },
      ...{ reason: 'output_limit_reached', message: 'Limit reached: output (1 MiB).' },
    },
  ])(
    'stop an agent that goes past its limit of $limit, and keep what it did',
    async ({ steps, limits, reason, message }) => {
      const run = await play(steps, { limits, engine: anEngine(steps, true, tokens) });

      // Its answer to being cancelled still says what it spent.
      expect(run).toMatchObject({ kind: 'failed', reason, message, usage: { tokens: counted } });
      expect(updates.length).toBeGreaterThan(0);
    },
    testTimeoutMs,
  );

  it(
    'stop an agent that is deaf to cancelling, whose tokens nobody then reports',
    async () => {
      const steps = [...calls(2), { do: 'hang', deaf: true } as const];
      const run = await play(steps, { limits: { ...roomy, steps: 1 } });
      expect(run).toMatchObject({
        reason: 'step_limit_reached',
        usage: { steps: 2, tokens: null },
      });
    },
    testTimeoutMs,
  );

  it(
    'let an agent finish that uses exactly as many steps as it may',
    async () => {
      const steps = [...calls(3), ...calls(3), end];
      const run = await play(steps, { limits: { ...roomy, steps: 3 } });
      expect(run).toMatchObject({ kind: 'finished', usage: { steps: 3 } });
    },
    testTimeoutMs,
  );

  it.each([
    ['Claude’s adapter', tokens, counted],
    [
      'Gemini',
      { quota: { token_count: { input_tokens: 7, output_tokens: 3 } } },
      { total: null, input: 7, cachedInput: null, cachedWrite: null, output: 3 },
    ],
    [
      'an agent that makes some of it up',
      { quota: { token_count: { totalTokens: 1e12, inputTokens: '5', outputTokens: 2.5 } } },
      null,
    ],
    ['an agent that reports none', { quota: null }, null],
  ])(
    'count tokens as %s reports them',
    async (_who, meta, expected) => {
      const run = await play([], { engine: anEngine([end], true, meta) });
      expect(run).toMatchObject({ kind: 'finished', usage: { tokens: expected } });
    },
    testTimeoutMs,
  );
});

describe('the job of an agent that misbehaves', () => {
  /** Runs the claim loop on one planner's job until it claims again; answers how the job ended. */
  async function jobEnd(steps: readonly AgentStep[]): Promise<readonly unknown[]> {
    const commit = parseCommitId('c0ffee'.padEnd(40, '0'));
    if (!commit.ok) {
      throw new Error(commit.error.message);
    }
    const job: ClaimedJob = {
      ...{ id: 'example-job', projectId: 'example-project', runId: 'example-run' },
      ...{ ticketId: null, briefId: 'example-brief', stage: 'plan', attempt: 1, engine: 'sim' },
      contract: claimedContract('planner'),
      ...{ baseCommit: commit.value, baseRunId: null, traceparent: null },
      ...{ fencingToken: 1, leaseDurationMs: 60_000 },
      ...{ limits: defaultRoleLimits.planner, baseTestsPassed: false },
    };
    const unused = () => Promise.reject(new Error('Not a call of a planner’s job.'));
    const deps: PlannerJobDeps = {
      api: {
        ...{ ticketOf: unused, pushBranch: unused },
        briefOf: () =>
          Promise.resolve({ kind: 'brief', brief: { title: 'Example', text: 'Example.' } }),
        capabilityOf: () =>
          Promise.resolve({ kind: 'capability', token, expiresAt: '2027-01-15T08:00:00.000Z' }),
        sendProgress: () => Promise.resolve('stored'),
      },
      toolsUrl: 'http://127.0.0.1:9/mcp',
      git: createGit({ timeoutMs: 10_000, host: process.env }),
      engines: createEngineSet([anEngine(steps)]),
      place: machinePlace({ host: process.env, unsafe: true }),
      ...{ startTimeoutMs: 20_000, silenceTimeoutMs: 500 },
      tests: { env: {}, timeoutMs: 1_000 },
      setup: { allowHosts: [], timeoutMs: 1_000 },
      bundlePathOf: () => join(root, 'unused.bundle'),
      log,
    };
    const ends: unknown[] = [];
    const claimedAgain = Promise.withResolvers<undefined>();
    let claims = 0;
    const done = { kind: 'done' } as const;
    const loop = startClaimLoop(
      {
        api: {
          claim: () => {
            claims += 1;
            if (claims === 1) {
              return Promise.resolve({ kind: 'claimed', job });
            }
            claimedAgain.resolve(undefined);
            return Promise.resolve({ kind: 'none' });
          },
          renew: () => Promise.resolve(done),
          release: (_job, reason) => {
            ends.push({ released: reason });
            return Promise.resolve(done);
          },
          complete: (_job, result: StageJobResult) => {
            ends.push(result);
            return Promise.resolve(done);
          },
        },
        handler: {
          run: (claimed, signal) =>
            runPlannerJob(
              deps,
              claimed,
              {
                ...{ path: workspace, branch: 'example', gitDir: join(workspace, '.git') },
                pipelineCommit: commit.value,
              },
              signal,
            ),
        },
        engines: () => deps.engines.names(),
        ...{ clock: systemClock, random: systemRandom },
        sleep: (_ms, signal) =>
          new Promise((_resolve, reject) => {
            const stop = () => {
              reject(new Error('stopped'));
            };
            if (signal.aborted) {
              stop();
            }
            signal.addEventListener('abort', stop, { once: true });
          }),
        log: { ...log, error: (details) => logged.push(details) },
      },
      { idlePollMs: 1_000, maxBackoffMs: 1_000 },
    );
    await claimedAgain.promise;
    await loop.stop();
    return ends;
  }

  it(
    'ends as failed once the agent has been silent too long, not left leased',
    async () => {
      const ends = await jobEnd([write('$CWD/plan.md'), { do: 'hang', deaf: false }]);
      expect(ends).toMatchObject([
        {
          ...{ outcome: 'failed', reason: 'agent_silent', change: null, test: null },
          permissions: { allowed: 0, refused: 1 },
        },
      ]);
    },
    testTimeoutMs,
  );

  it(
    'ends as failed with the exit status when the agent crashes',
    async () => {
      expect(await jobEnd([{ do: 'crash', exitCode: 3, stderr: '' }])).toMatchObject([
        {
          ...{ outcome: 'failed', reason: 'agent_crashed' },
          message: 'The agent exited before its turn ended, with code 3.',
        },
      ]);
    },
    testTimeoutMs,
  );
});
