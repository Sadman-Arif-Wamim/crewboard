// An engine from a configuration file, from the file to the job's completion: real git and real
// programs, with every request the runner makes recorded. Whatever the engine does, its command,
// its arguments, and its variables' names and values never leave the runner.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommitId } from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { OrgId } from '@crewboard/kernel';
import { systemClock, systemRandom } from '@crewboard/kernel/system';
import { createCrewboardClient } from '@crewboard/sdk';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runAgentJob, type AgentWorkspace } from './agent-job.ts';
import { stageJobApi } from './api.ts';
import { startClaimLoop } from './claim-loop.ts';
import { checkEngine, createEngineSet, readRunnerFile, type StartableEngine } from './engines.ts';
import { allowlistedEnvironment } from './programs.ts';
import { runApi } from './run-api.ts';
import { machinePlace } from './sandbox/place.ts';

const git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const place = machinePlace({ host: process.env, unsafe: true });
const branch = 'crewboard/example-ticket/example-run';
const variable = 'EXAMPLE_ENGINE_VARIABLE';
const value = 'example-engine-variable-value';
const argument = '--example-engine-argument';
/** Said beside them. A search that must not find them has to find this. */
const marker = 'example-harmless-marker';
const simulatedAgent = fileURLToPath(import.meta.resolve('@crewboard/sim/stdio'));

const parsedOrgId = OrgId.parse('01936d8a-0000-7000-8000-000000000001');
if (!parsedOrgId.ok) {
  throw new Error('Expected a valid organization ID.');
}
const orgId = parsedOrgId.value;

/** Says all it was started with, in a message, its error output and the error that ends it. */
const tellsEverything = `
const all = ['${marker}', process.execPath, ...process.argv, process.env.${variable}].join(' ');
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') send({ id, result: { sessionId: 'example' } });
  if (method === 'session/prompt') {
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: all } };
    send({ method: 'session/update', params: { sessionId: 'example', update } });
    console.error(all);
    send({ id, error: { code: -32000, message: 'Failed: ' + all } });
  }
});`;

const retry = {
  ...{ max_attempts: 1, initial_interval_seconds: 1 },
  ...{ backoff_coefficient: 1, max_interval_seconds: 1 },
};
/** One build stage, whose test command always passes. */
const pipeline = {
  version: 1,
  stages: [
    {
      ...{ name: 'build', kind: 'agent', timeout_minutes: 5, retry },
      test_command: [process.execPath, '-e', 'process.exit(0)'],
    },
    { name: 'review', kind: 'human', timeout_minutes: 60 },
    { name: 'merge', kind: 'merge', timeout_minutes: 5, retry },
  ],
};

let root: string;
let workspace: AgentWorkspace;
let baseCommit: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-engines-int-'));
  const source = join(root, 'source');
  await git.run(['init', '--quiet', '--initial-branch=main', source], { signal });
  await writeFile(join(source, 'README.md'), 'Example\n');

  await mkdir(join(source, '.crewboard'));
  await writeFile(join(source, '.crewboard', 'pipeline.json'), JSON.stringify(pipeline));
  await git.run(['-C', source, 'add', '--all'], { signal });
  await git.run(['-C', source, 'commit', '--quiet', '-m', 'base'], { signal });
  baseCommit = (await git.run(['-C', source, 'rev-parse', 'HEAD'], { signal })).trim();
  await git.run(['-C', source, 'switch', '--quiet', '-c', branch], { signal });
  const pipelineCommit = parseCommitId(baseCommit);
  if (!pipelineCommit.ok) {
    throw new Error(pipelineCommit.error.message);
  }
  workspace = {
    ...{ path: source, branch, gitDir: join(source, '.git') },
    pipelineCommit: pipelineCommit.value,
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The engine `alt-sim`, read from a file and checked as the runner does at startup. */
async function altSim(command: readonly string[]): Promise<StartableEngine> {
  const path = join(root, 'runner.json');
  const engine = { name: 'alt-sim', command, pass_env: [variable] };
  await writeFile(path, JSON.stringify({ engines: [engine] }));
  const configured = await readRunnerFile(path);
  const [entry] = configured.ok ? configured.value.engines : [];
  const checked =
    entry &&
    (await checkEngine(
      entry,
      { ...process.env, [variable]: value },
      { warn: () => undefined },
      place,
    ));
  if (checked === undefined) {
    throw new Error('Expected an engine that can start.');
  }
  return checked;
}

/** Runs the claim loop on one job for `alt-sim`, until it claims again; answers what was sent. */
async function runOneJob(command: readonly string[]) {
  const sent: { readonly path: string; readonly all: string; readonly body: string }[] = [];
  const claims: unknown[] = [];
  const secondClaim = Promise.withResolvers<undefined>();
  const json = (body: unknown) => Response.json(body);
  const answer = async (path: string): Promise<Response> => {
    if (path.endsWith('/claim')) {
      if (claims.length > 1) {
        secondClaim.resolve(undefined);
        return new Response(null, { status: 204 });
      }
      return json({
        job: {
          ...{ id: 'example-job', project_id: 'example-project', kind: 'ticket' },
          ...{ ticket_id: 'example-ticket', brief_id: null, run_id: 'example-run' },
          ...{ stage: 'build', attempt: 1, engine: 'alt-sim' },
          contract: {
            version: 1,
            instructions: 'Example instructions.',
            permissions: { change_files: true, run_commands: false, use_network: false },
          },
          limits: { time_minutes: 60, steps: 300, output_mib: 64 },
          base_tests_passed: false,
          ...{ base_commit: baseCommit, base_run_id: null, traceparent: null },
        },
        lease: {
          ...{ fencing_token: 1, expires_at: '2027-01-15T08:00:30.000Z' },
          lease_duration_ms: 60_000,
        },
      });
    }
    if (path.endsWith('/ticket')) {
      const description = 'script: add-greeting';
      return json({ title: 'Add a greeting', description, lane: 'backend', notes: null });
    }
    if (path.endsWith('/capability-token')) {
      const token = 'eyExampleHeader.eyExamplePayload.example-signature-that-signs-nothing';
      return json({ token, expires_at: '2027-01-15T08:00:00.000Z' });
    }
    if (path.endsWith('/branch')) {
      return json({
        commit: (await git.run(['-C', workspace.path, 'rev-parse', 'HEAD'], { signal })).trim(),
      });
    }
    return new Response(null, { status: 204 });
  };
  const client = createCrewboardClient({
    baseUrl: 'http://crewboard.example',
    maxAttempts: 1,
    fetch: async (request) => {
      const body = Buffer.from(await request.arrayBuffer()).toString('latin1');
      const { pathname } = new URL(request.url);
      const headers = JSON.stringify([...request.headers]);
      sent.push({ path: pathname, all: `${request.url}\n${headers}\n${body}`, body });
      if (pathname.endsWith('/claim')) {
        claims.push(JSON.parse(body));
      }
      return answer(pathname);
    },
  });
  const engines = createEngineSet([await altSim(command)]);
  const run = {
    api: runApi(client, orgId, 'example-credential'),
    ...{ toolsUrl: 'http://127.0.0.1:9/mcp', git, engines, place, startTimeoutMs: 20_000 },
    silenceTimeoutMs: 20_000,
    tests: { env: allowlistedEnvironment(process.env), timeoutMs: 20_000 },
    setup: { allowHosts: [], timeoutMs: 20_000 },
    bundlePathOf: () => join(root, 'branch.bundle'),
    log: { info: () => undefined, warn: () => undefined },
  };
  const quiet = () => undefined;
  const loop = startClaimLoop(
    {
      api: stageJobApi(client, orgId, 'example-credential', {
        ...{ mostBesideTurnMs: 60_000, downloadsDependencies: false },
      }),
      handler: { run: (job, stopping) => runAgentJob(run, job, workspace, stopping) },
      engines: () => engines.names(),
      ...{ clock: systemClock, random: systemRandom },
      sleep: (_ms, stopping) =>
        new Promise((_resolve, reject) => {
          const onStop = () => {
            reject(new Error('stopped'));
          };
          // The loop may be stopped before it starts to wait.
          if (stopping.aborted) {
            onStop();
          } else {
            stopping.addEventListener('abort', onStop, { once: true });
          }
        }),
      log: { info: quiet, warn: quiet, error: quiet },
    },
    { idlePollMs: 1_000, maxBackoffMs: 1_000 },
  );
  await secondClaim.promise;
  await loop.stop();
  const completion = sent.find(({ path }) => path.endsWith('/complete'));
  const text = Buffer.from(completion?.body ?? 'null', 'latin1').toString('utf8');
  return { sent, claims, completion: JSON.parse(text) as unknown };
}

/**
 * No request holds anything an engine is started with, as it is or as JSON writes it. `harmless` is
 * a text that must be found, or the search would prove nothing.
 */
function expectNothingLeft(
  sent: readonly { readonly path: string; readonly all: string }[],
  harmless: string,
) {
  expect(
    sent.some(({ all }) => all.includes(harmless)),
    `the search finds ${harmless}`,
  ).toBe(true);
  for (const secret of [variable, value, argument, process.execPath, simulatedAgent]) {
    for (const form of [secret, JSON.stringify(secret).slice(1, -1)]) {
      for (const { path, all } of sent) {
        expect(all.includes(form), `${path} holds ${secret}`).toBe(false);
      }
    }
  }
}

it('completes a job with the engine, telling the server its name alone', async () => {
  const { sent, claims, completion } = await runOneJob([
    ...[process.execPath, simulatedAgent, '--seed', '5'],
  ]);
  expect(completion).toMatchObject({ outcome: 'succeeded' });
  expect(claims).toEqual([
    { engines: ['alt-sim'], beside_turn_ms: 60_000, downloads_dependencies: false },
    { engines: ['alt-sim'], beside_turn_ms: 60_000, downloads_dependencies: false },
  ]);
  expect(sent.map(({ path }) => path.split('/').at(-1))).toEqual(
    expect.arrayContaining(['claim', 'progress', 'branch', 'complete']),
  );
  expectNothingLeft(sent, 'alt-sim');
}, 60_000);

it('reports an engine that repeats all it was started with, without what it repeats', async () => {
  const script = join(root, 'agent.cjs');
  await writeFile(script, tellsEverything);
  const { sent, claims, completion } = await runOneJob([process.execPath, script, argument]);
  expect(completion).toMatchObject({ outcome: 'failed', reason: 'agent_failed' });
  expect(sent.find(({ path }) => path.endsWith('/progress'))?.body).toContain('[redacted]');
  // It started, so it is still offered.
  expect(claims.at(-1)).toEqual({
    engines: ['alt-sim'],
    beside_turn_ms: 60_000,
    downloads_dependencies: false,
  });
  expectNothingLeft(sent, marker);
}, 60_000);

it('fails the job and stops offering the engine when it does not start', async () => {
  const script = join(root, 'broken.cjs');
  await writeFile(script, `console.error(process.argv, process.env.${variable}); process.exit(3);`);
  const { sent, claims, completion } = await runOneJob([process.execPath, script, argument]);
  expect(completion).toMatchObject({
    ...{ outcome: 'failed', reason: 'engine_unavailable' },
    message: 'The engine alt-sim could not start; the runner’s log says why.',
  });
  expect(claims).toEqual([
    { engines: ['alt-sim'], beside_turn_ms: 60_000, downloads_dependencies: false },
    { engines: [], beside_turn_ms: 60_000, downloads_dependencies: false },
  ]);
  // It never got to say anything, so only its name is there to find.
  expectNothingLeft(sent, 'could not start');
}, 60_000);
