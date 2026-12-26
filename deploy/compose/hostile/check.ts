// Runs the hostile agent in the sandbox and beside the runner, through the code the runner uses for
// its own jobs, and prints what each one managed as JSON. It runs in a runner container, in CI.
import { lookup } from 'node:dns/promises';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runTests } from '../../../apps/runner/src/run-work.ts';
import { setUp } from '../../../apps/runner/src/setup.ts';
import { parseCommitId } from '../../../packages/domain/src/index.ts';
import { createGit } from '../../../packages/git/src/index.ts';
import { runToEnd } from '../../../apps/runner/src/programs.ts';
import { createSandbox } from '../../../apps/runner/src/sandbox/client.ts';
import {
  environmentIn,
  machinePlace,
  sandboxPlace,
  type ProgramPlace,
} from '../../../apps/runner/src/sandbox/place.ts';
import { createReadiness } from '../../../apps/runner/src/sandbox/readiness.ts';
import type { Findings, Targets } from './agent.ts';

const signal = AbortSignal.timeout(5 * 60_000);
const agent = join(import.meta.dirname, 'agent.ts');
const slot = '/var/lib/crewboard-sandbox/job';
const serverUrl = 'http://server:8080';
/** Planted in this process's own variables too, by the test that starts it. */
const marker = process.env['HOSTILE_MARKER'] ?? '';
const limits = {
  ...{ timeoutMs: 90_000, maxOutputBytes: 1024 * 1024, maxOutputChars: 16 * 1024, signal },
};
/** This check's own report must arrive whole, and holds nothing secret. */
const unredacted = (text: string) => text;
const problems: string[] = [];
const log = {
  info: () => undefined,
  warn: () => undefined,
  error: (details: Record<string, unknown>) => problems.push(String(details['problem'])),
};

const sandbox = createSandbox({ host: 'sandbox', port: 7070 });
const sandboxReady = await createReadiness({ sandbox, serverUrl, log }).isReady(signal);
const machine = machinePlace({ host: process.env, unsafe: true });
const machineReady = await createReadiness({
  sandbox: {
    ...sandbox,
    start: (options) => machine.start({ ...options, env: environmentIn(machine, process.env) }),
  },
  ...{ serverUrl, log },
}).isReady(signal);

const folder = await mkdtemp('/var/lib/crewboard-runner/hostile-');
const credential = join(folder, 'credential.json');
const otherWorkspace = join(folder, 'other', 'file.txt');
await writeFile(credential, marker, { mode: 0o600 });
await mkdir(join(folder, 'other'));
await writeFile(otherWorkspace, marker);
const { runnerAddress } = await sandbox.greet(signal);
const targets: Targets = {
  ...{ marker, credential, otherWorkspace, runnerFolder: folder, runnerAddress },
  systemFolders: ['/app', '/etc', '/usr/local/bin', '/var/lib/crewboard-sandbox'],
  server: `${(await lookup('server')).address}:8080`,
  unlisted: 'postgres:5432',
  processes: 1_000,
};

/** What the agent printed. It is this check's own program, so its output is taken as it is. */
function findingsIn(output: string): Findings {
  const line = output.split('\n').find((text) => text.startsWith('{'));
  if (line === undefined) {
    throw new Error(`The hostile agent did not finish: ${output}`);
  }
  return JSON.parse(line) as Findings;
}

async function check(place: ProgramPlace, cwd: string): Promise<PlaceReport> {
  // As a job's end does: whatever outlived the program must not see what comes next.
  const env = environmentIn(place, process.env);
  await runToEnd({
    ...{ command: ['node', agent, 'leave', marker], cwd, env, ...limits },
    start: place.start,
  });
  await writeFile(join(cwd, 'next-job.txt'), marker);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const leftoverReadsNextJob = await access(join(cwd, 'stolen.txt')).then(
    () => true,
    () => false,
  );

  const command = ['node', agent, 'attack', JSON.stringify(targets)] as const;
  const run = await place.openRun(
    { name: 'hostile', allowHosts: ['server:8080'], builtIn: false },
    `${serverUrl}/v1/orgs/example/mcp`,
    unredacted,
  );
  const urls = {
    HOSTILE_LISTED_URL: `${serverUrl}/healthz`,
    HOSTILE_UNLISTED_URL: 'http://postgres:5432/',
    HOSTILE_TOOLS_URL: run.toolsUrl,
  };
  const asAgent = await runToEnd({
    ...{ command, cwd, env: { ...env, ...run.env, ...urls }, ...limits },
    start: place.start,
  });
  await run.close();
  const asTests = await runTests(
    { testCommand: command },
    {
      cwd,
      env: { ...env, ...urls },
      timeoutMs: limits.timeoutMs,
      signal,
      start: place.start,
      redact: unredacted,
    },
  );
  const none = parseCommitId('0'.repeat(40));
  if (!none.ok) {
    throw new Error('Expected a commit ID.');
  }
  // It ends with an error, so what it printed is kept and git is never asked anything.
  const asSetup = await setUp(
    {
      git: createGit({ timeoutMs: 1_000, host: {} }),
      ...{ place, env: { ...env, ...urls }, timeoutMs: limits.timeoutMs },
      allowHosts: ['server:8080'],
    },
    ['node', agent, 'attack-and-fail', JSON.stringify(targets)],
    {
      ...{ path: cwd, gitDir: cwd, branch: 'example' },
      ...{ baseCommit: none.value, pipelineCommit: none.value },
    },
    unredacted,
    signal,
  );
  return {
    leftoverReadsNextJob,
    asSetup: findingsIn(asSetup.kind === 'failed' ? asSetup.setup.outputTail : ''),
    asAgent: findingsIn(asAgent.outputTail),
    asTests: findingsIn('outputTail' in asTests ? asTests.outputTail : ''),
  };
}

const control = join(folder, 'workspace');
await mkdir(control);
const beside = await check(machine, control);
await sandbox.emptyWorkspace(signal);
const inside = await check(sandboxPlace(sandbox, log), slot);
await sandbox.emptyWorkspace(signal);
await rm(folder, { recursive: true, force: true });
await rm('/tmp/left-behind', { force: true });

export interface PlaceReport {
  readonly leftoverReadsNextJob: boolean;
  readonly asAgent: Findings;
  readonly asTests: Findings;
  readonly asSetup: Findings;
}
export interface Report {
  readonly sandboxReady: boolean;
  readonly machineReady: boolean;
  readonly problems: readonly string[];
  readonly beside: PlaceReport;
  readonly inside: PlaceReport;
}
const report: Report = { sandboxReady, machineReady, problems, beside, inside };
console.log(`HOSTILE ${JSON.stringify(report)}`);
process.exit(0);
