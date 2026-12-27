// Sets projects up in the real sandbox (ADR 0054), through the code the runner uses for its own jobs,
// and prints what happened as JSON. It runs in a runner container, in CI. Its registry is a container
// of the test's own; nothing here reaches the internet.
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { runToEnd } from '../../../apps/runner/src/programs.ts';
import { commitWork, runTests, type RunCheckout } from '../../../apps/runner/src/run-work.ts';
import { createSandbox } from '../../../apps/runner/src/sandbox/client.ts';
import { sandboxPlace } from '../../../apps/runner/src/sandbox/place.ts';
import { createReadiness } from '../../../apps/runner/src/sandbox/readiness.ts';
import {
  setUp,
  setUpAnew,
  setupFailureWords,
  type PreparedWorkspace,
  type SetupDeps,
} from '../../../apps/runner/src/setup.ts';
import { parseCommitId } from '../../../packages/domain/src/index.ts';
import { createGit } from '../../../packages/git/src/index.ts';
import { projectFiles, registryAddress, tarballPath, writeAll } from './project.ts';

const signal = AbortSignal.timeout(6 * 60_000);
const slot = '/var/lib/crewboard-sandbox/job';
const setupFolder = '/var/lib/crewboard-setup';
const serverUrl = 'http://server:8080';
/** Printed by every program here: a check that something is absent has to find this. */
const marker = 'example-harmless-marker';
/** What the runner would log, which says why a connection failed. */
const logged: string[] = [];
const keep = (details: Record<string, unknown>, message: string) => {
  logged.push(`${message} ${JSON.stringify(details)}`);
};
const log = { info: keep, warn: keep, error: keep };
const asItIs = (text: string) => text;

const sandbox = createSandbox({ host: 'sandbox', port: 7070 });
const sandboxReady = await createReadiness({ sandbox, serverUrl, log }).isReady(signal);
const place = sandboxPlace(sandbox, log);
const git = createGit({ timeoutMs: 60_000, host: process.env });
const deps = (allowHosts: readonly string[]): SetupDeps => ({
  ...{ git, place, allowHosts, timeoutMs: 120_000, env: { EXAMPLE_MARKER: marker } },
});
const listed = deps([registryAddress]);
const unlisted = deps([]);
const npmCi = ['npm', 'ci'] as const;

/** The project in the sandbox's workspace, as the runner checks a job out. */
async function aCheckout(folder: string): Promise<RunCheckout> {
  const source = join(folder, 'source');
  const branch = 'crewboard/example-ticket/example-run';
  const inSource = (...args: string[]) => git.run(['-C', source, ...args], { signal });
  await git.run(['init', '--quiet', '--initial-branch=main', source], { signal });
  await writeAll(source, projectFiles());
  await inSource('add', '--all');
  await inSource('commit', '--quiet', '-m', 'base');
  const commit = parseCommitId((await inSource('rev-parse', 'HEAD')).trim());
  if (!commit.ok) {
    throw new Error('Expected a commit ID.');
  }
  await sandbox.emptyWorkspace(signal);
  await inSource('worktree', 'add', '--quiet', '-B', branch, slot, commit.value);
  const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'], { signal, cwd: slot })).trim();
  return { path: slot, gitDir, branch, baseCommit: commit.value, pipelineCommit: commit.value };
}

const outputOf = (prepared: PreparedWorkspace) =>
  prepared.kind === 'failed' ? prepared.setup.outputTail : '';

/** What a script printed as JSON on its last line. It is this check's own, so it is taken as it is. */
function printed(output: string): unknown {
  const line = output.trim().split('\n').at(-1) ?? '';
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`A program of the check did not finish: ${output}`);
  }
}

const node = (script: string, ...args: readonly string[]) =>
  ['node', '-e', script, '--', ...args] as const;

/** Asks each address, and a server of its own, and answers the statuses; 0 where nothing answers. */
const asks = node(
  `const { createServer } = require('node:http');
  const status = (url) => fetch(url, { signal: AbortSignal.timeout(5000) }).then((a) => a.status, () => 0);
  const own = createServer((_request, response) => response.end()).listen(0, '127.0.0.1', async () => {
    const [registry, server] = process.argv.slice(1);
    const self = 'http://127.0.0.1:' + own.address().port;
    const answers = { registry: await status(registry), server: await status(server), self: await status(self) };
    console.log(JSON.stringify(answers));
    process.exit(1);
  });`,
  `http://${registryAddress}${tarballPath}`,
  `${serverUrl}/healthz`,
);
interface Answers {
  readonly registry: number;
  readonly server: number;
  readonly self: number;
}

/** Looks for what an earlier program left, then leaves the marker itself and reads it back. */
const leaves = node(`
  const { readFileSync, writeFileSync } = require('node:fs');
  const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
  const files = ['${setupFolder}/left', '/tmp/left'];
  const before = files.map(read);
  for (const file of files) writeFileSync(file, '${marker}');
  console.log(JSON.stringify({ before, after: files.map(read), env: process.env }));
  process.exit(1);`);
interface Left {
  readonly before: readonly (string | null)[];
  readonly after: readonly (string | null)[];
  readonly env: Readonly<Record<string, string>>;
}

/** Writes a gibibyte in pieces, then waits to be stopped. */
const fills = (folder: string) =>
  node(
    `const { appendFileSync } = require('node:fs');
    let written = 0;
    const next = () => {
      if (written === 64) return setInterval(() => {}, 1000);
      appendFileSync(process.argv[1] + '/filler', Buffer.alloc(1 << 24, 'x'));
      written += 1;
      setTimeout(next, 50);
    };
    console.log('${marker}');
    next();`,
    folder,
  );

const inPlace = (command: readonly [string, ...string[]], env: Readonly<Record<string, string>>) =>
  runToEnd({
    ...{ command, cwd: slot, env, signal, timeoutMs: 90_000, start: place.start },
    ...{ maxOutputBytes: 64 * 1024, maxOutputChars: 16 * 1024 },
  });

async function check(folder: string) {
  const checkout = await aCheckout(folder);
  const tests = async () => {
    const options = { cwd: slot, env: {}, timeoutMs: 60_000, signal, redact: asItIs };
    const run = await runTests(
      { testCommand: ['npm', 'test'] },
      { ...options, start: place.start },
    );
    return run.status;
  };

  const first = await setUp(listed, npmCi, checkout, asItIs, signal);
  if (first.kind === 'failed') {
    throw new Error(`The setup failed: ${JSON.stringify([first.setup, ...logged])}`);
  }
  const testsAfterFirst = await tests();
  await writeAll(slot, { 'src/greeting.js': 'export const greeting = 1;\n' });
  const work = await commitWork(git, checkout, 'Example', signal, first.setupMade);
  const again = await setUpAnew(listed, npmCi, checkout, asItIs, signal);
  const whyAgainFailed = again.kind === 'failed' ? [again.setup, ...logged] : [];
  const testsAfterSecond = await tests();

  const refused = await setUpAnew(unlisted, npmCi, checkout, asItIs, signal);
  const asSetup = await setUp(listed, asks, checkout, asItIs, signal);
  const allowHosts = ['server:8080'];
  const agentRun = await place.openRun(
    { name: 'example', allowHosts, builtIn: false },
    `${serverUrl}/v1/orgs/example/mcp`,
    asItIs,
  );
  const asAgent = await inPlace(asks, agentRun.env);
  await agentRun.close();
  const asTests = await inPlace(asks, {});

  const firstLeft = await setUp(unlisted, leaves, checkout, asItIs, signal);
  const secondLeft = await setUp(unlisted, leaves, checkout, asItIs, signal);
  const agentLeft = await inPlace(leaves, {});

  const nothing = { name: 'example-project', version: '1.0.0' };
  await sandbox.emptyWorkspace(signal);
  await writeAll(slot, {
    'package.json': JSON.stringify(nothing),
    'package-lock.json': JSON.stringify({
      ...{ ...nothing, lockfileVersion: 3, requires: true, packages: { '': nothing } },
    }),
  });
  const nothingToInstall = await setUp(unlisted, npmCi, checkout, asItIs, signal);

  const filled = [];
  for (const target of [slot, setupFolder]) {
    // Or the first one's file would stop the second.
    await sandbox.emptyWorkspace(signal);
    const { kind, outputTail } = await inPlace(fills(target), {});
    filled.push({ kind, outputTail });
  }
  await sandbox.emptyWorkspace(signal);

  return {
    sandboxReady,
    setupMade: [...first.setupMade],
    filesChanged: work.kind === 'committed' ? work.diff.filesChanged : 0,
    setups: [first.kind, again.kind],
    whyAgainFailed,
    tests: [testsAfterFirst, testsAfterSecond],
    refused:
      refused.kind === 'failed'
        ? { ...refused.setup, words: setupFailureWords(unlisted, refused.setup, 'unchanged work') }
        : null,
    asSetup: printed(outputOf(asSetup)) as Answers,
    asAgent: printed(asAgent.outputTail) as Answers,
    asTests: printed(asTests.outputTail) as Answers,
    left: [outputOf(firstLeft), outputOf(secondLeft), agentLeft.outputTail].map(
      (output) => printed(output) as Left,
    ),
    nothingToInstall: { kind: nothingToInstall.kind, output: outputOf(nothingToInstall) },
    filled,
  };
}

export type Report = Awaited<ReturnType<typeof check>>;

const folder = await mkdtemp('/var/lib/crewboard-runner/dependencies-');
try {
  console.log(`DEPENDENCIES ${JSON.stringify(await check(folder))}`);
} finally {
  await rm(folder, { recursive: true, force: true });
}
process.exit(0);
