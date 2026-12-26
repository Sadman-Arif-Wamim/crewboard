// An engine that prints its key everywhere it can (ADR 0046): in a message, a tool call, a call of
// the board's tools, its error output, a file and its project's tests. Real git and real programs,
// with all that reaches the server recorded. A harmless marker goes beside the key each time, and
// the search that must not find the key has to find the marker.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultRoleLimits, parseCommitId, parseEngineName } from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgentJob, type AgentJobDeps, type AgentWorkspace } from './agent-job.ts';
import { createEngineSet } from './engines.ts';
import { allowlistedEnvironment } from './programs.ts';
import { machinePlace } from './sandbox/place.ts';
import { claimedContract } from './test-support/contract.ts';

const git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const branch = 'crewboard/example-ticket/example-run';
const token = 'eyExampleHeader.eyExamplePayload.example-signature-that-signs-nothing';
const variable = 'EXAMPLE_ENGINE_KEY';
const key = 'example/engine+key 0123456789';
const marker = 'harmless-marker';

/** Prints `<marker>-<where> <key>`, plain and in base64, in each place, then ends as told. */
const leakyAgent = `
const { mkdirSync, writeFileSync } = require('node:fs');
const key = process.env.${variable};
const leak = (where) => '${marker}-' + where + ' ' + key + ' ' + Buffer.from(key).toString('base64');
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const update = (update) => send({ method: 'session/update', params: { sessionId: 'example', update } });
let tools;
async function work(id) {
  for (const text of leak('message').match(/.{1,5}/g)) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  }
  update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: leak('tool-call') });
  await fetch(tools.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...Object.fromEntries(tools.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: { text: leak('board') } } }),
  });
  console.error(leak('stderr'));
  mkdirSync('ignored');
  writeFileSync('ignored/left.txt', leak('tests'));
  writeFileSync('work.txt', 'Some work.');
  const end = process.argv[2];
  if (end === 'change') writeFileSync('example.config', 'key = ' + key);
  if (end === 'fail') send({ id, error: { code: -32000, message: 'Example failure.' } });
  else send({ id, result: { stopReason: 'end_turn' } });
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  }
  if (method === 'session/new') {
    tools = params.mcpServers[0];
    send({ id, result: { sessionId: 'example' } });
  }
  if (method === 'session/prompt') void work(id);
});`;

const retry = {
  ...{ max_attempts: 1, initial_interval_seconds: 1 },
  ...{ backoff_coefficient: 1, max_interval_seconds: 1 },
};
const pipeline = {
  version: 1,
  stages: [
    {
      ...{ name: 'build', kind: 'agent', timeout_minutes: 5, retry },
      test_command: [
        ...[process.execPath, '-e'],
        'console.log(require("node:fs").readFileSync("ignored/left.txt", "utf8"))',
      ],
    },
    { name: 'review', kind: 'human', timeout_minutes: 60 },
    { name: 'merge', kind: 'merge', timeout_minutes: 5, retry },
  ],
};

let root: string;
let board: Server;
/** All that reached the server, in the order it did. */
let sent: string[];
let boardHeaders: (string | undefined)[];
let pushes: number;
let logged: string;

beforeEach(async () => {
  sent = [];
  boardHeaders = [];
  pushes = 0;
  logged = '';
  root = await mkdtemp(join(tmpdir(), 'crewboard-secrets-int-'));
  const path = join(root, 'workspace');
  await git.run(['init', '--quiet', '--initial-branch=main', path], { signal });
  await writeFile(join(path, '.gitignore'), 'ignored/\n');
  await mkdir(join(path, '.crewboard'));
  await writeFile(join(path, '.crewboard', 'pipeline.json'), JSON.stringify(pipeline));
  await git.run(['-C', path, 'add', '--all'], { signal });
  await git.run(['-C', path, 'commit', '--quiet', '-m', 'base'], { signal });
  await writeFile(join(root, 'agent.cjs'), leakyAgent);
  board = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      sent.push(body);
      boardHeaders.push(request.headers.authorization);
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => board.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  board.closeAllConnections();
  board.close();
  await rm(root, { recursive: true, force: true });
});

/** Runs a job whose agent ends as `end` says; its result is among what was sent. */
async function runLeakyJob(end: 'succeed' | 'fail' | 'change', isContained: boolean) {
  const path = join(root, 'workspace');
  const base = parseCommitId((await git.run(['-C', path, 'rev-parse', 'HEAD'], { signal })).trim());
  const name = parseEngineName('leaky');
  if (!base.ok || !name.ok) {
    throw new Error('Expected valid test values.');
  }
  await git.run(['-C', path, 'switch', '--quiet', '-c', branch], { signal });
  const workspace: AgentWorkspace = {
    path,
    branch,
    gitDir: join(path, '.git'),
    pipelineCommit: base.value,
  };
  const log = (details: unknown) => {
    logged += `${JSON.stringify(details)}\n`;
  };
  const deps: AgentJobDeps = {
    api: {
      ticketOf: () =>
        Promise.resolve({
          kind: 'ticket',
          ticket: { title: 'Example', description: 'Example.', lane: 'backend', notes: null },
        }),
      capabilityOf: () =>
        Promise.resolve({ kind: 'capability', token, expiresAt: '2027-01-15T08:00:00.000Z' }),
      sendProgress: (_job, entries) => {
        sent.push(JSON.stringify(entries));
        return Promise.resolve('stored');
      },
      pushBranch: async () => {
        pushes += 1;
        const commit = await git.run(['-C', path, 'rev-parse', 'HEAD'], { signal });
        sent.push(await git.run(['-C', path, 'show', 'HEAD'], { signal }));
        return { kind: 'pushed', commit: commit.trim() };
      },
    },
    toolsUrl: `http://127.0.0.1:${String((board.address() as AddressInfo).port)}/mcp`,
    git,
    engines: createEngineSet([
      {
        ...{ name: name.value, command: [process.execPath, join(root, 'agent.cjs'), end] },
        env: { ...allowlistedEnvironment(process.env), [variable]: key },
        ...{ builtIn: false, secrets: [key], keys: [{ variable, value: key }], allowHosts: [] },
      },
    ]),
    place: { ...machinePlace({ host: process.env, unsafe: true }), isContained },
    ...{ startTimeoutMs: 20_000, silenceTimeoutMs: 20_000 },
    tests: { env: allowlistedEnvironment(process.env), timeoutMs: 20_000 },
    setup: { allowHosts: [], timeoutMs: 20_000 },
    bundlePathOf: () => join(root, 'branch.bundle'),
    log: { info: log, warn: log },
  };
  const run = await runAgentJob(
    deps,
    {
      ...{ id: 'example-job', projectId: 'example-project', ticketId: 'example-ticket' },
      ...{ briefId: null, runId: 'example-run', stage: 'build', attempt: 1, engine: 'leaky' },
      ...{ contract: claimedContract('builder'), baseCommit: base.value, baseRunId: null },
      ...{ fencingToken: 1, leaseDurationMs: 60_000, traceparent: null },
      ...{ limits: defaultRoleLimits.builder, baseTestsPassed: false },
    },
    workspace,
    signal,
  );
  sent.push(JSON.stringify(run));
  return run;
}

/** The places whose marker is in `texts`; fails if the key is there in any form. */
function placesIn(texts: readonly string[]): readonly string[] {
  const all = texts.join('\n');
  for (const form of [key, encodeURIComponent(key), Buffer.from(key).toString('base64')]) {
    expect(all.includes(form), form).toBe(false);
  }
  return ['message', 'tool-call', 'board', 'stderr', 'tests'].filter((where) =>
    all.includes(`${marker}-${where} [redacted] [redacted]`),
  );
}

describe('an engine that prints its key', () => {
  it('has it taken out of all that the server gets, and of the log', async () => {
    const run = await runLeakyJob('succeed', false);
    expect(run).toMatchObject({ kind: 'finished', result: { outcome: 'succeeded' } });
    expect(placesIn(sent)).toEqual(['message', 'tool-call', 'board', 'tests']);
    // The board still gets the run's token, without which it would refuse the call.
    expect(boardHeaders).toEqual([`Bearer ${token}`]);
    expect(pushes).toBe(1);
  }, 60_000);

  it.each([
    ['is quoted, redacted, when it ran in the sandbox', true],
    ['stays in the runner’s log when it did not', false],
  ])(
    'fails with its error output, which %s',
    async (_what, isContained) => {
      const run = await runLeakyJob('fail', isContained);
      expect(run).toMatchObject({ kind: 'finished', result: { reason: 'agent_failed' } });
      expect(placesIn([JSON.stringify(run)])).toEqual(isContained ? ['stderr'] : []);
      expect(placesIn([logged])).toEqual(['stderr']);
      expect(placesIn(sent)).toContain('board');
    },
    60_000,
  );

  it('fails, pushing nothing, when its change holds the key', async () => {
    const run = await runLeakyJob('change', true);
    expect(run).toMatchObject({
      kind: 'finished',
      result: {
        ...{ outcome: 'failed', reason: 'secret_in_change', change: null, test: null },
        message:
          'The change holds a key that the engine was given, in example.config. Nothing was pushed.',
      },
    });
    expect(pushes).toBe(0);
    expect(logged).toContain(variable);
    expect(placesIn([...sent, logged])).toEqual(['message', 'tool-call', 'board']);
  }, 60_000);
});
