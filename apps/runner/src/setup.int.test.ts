// A project's setup command, run for real on this machine, with the gateway its sandbox would have.
// Every address it tries is on this machine or made up, and none is ever reached outside.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  maxRunFailureMessageLength,
  parseCommitId,
  type CommitId,
  type FailedSetup,
} from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowlistedEnvironment } from './programs.ts';
import type { RunCheckout } from './run-work.ts';
import { openGateway } from './sandbox/gateway.ts';
import { machinePlace, type ProgramPlace } from './sandbox/place.ts';
import {
  lacksLockfile,
  setUp,
  setUpAnew,
  setupFailureWords,
  type PreparedWorkspace,
  type SetupDeps,
} from './setup.ts';

const git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
/** Stands for a secret of the engine's; `marker` is printed beside it, and must be there. */
const [key, marker] = ['example-engine-key', 'example-harmless-marker'];
const redact = (text: string) => text.replaceAll(key, '[redacted]');
const machine = machinePlace({ host: process.env, unsafe: true });
/** This machine, but setup's way out is the sandbox's gateway. */
const contained: ProgramPlace = {
  ...machine,
  isContained: true,
  openSetup: (allowHosts) =>
    openGateway({
      ...{ address: '127.0.0.1', allowHosts, listedIn: 'setup.allow_hosts' },
      log: { info: () => undefined },
    }),
};
let root: string;
let checkout: RunCheckout;
const inGit = (...args: string[]) => git.run(args, { signal, cwd: checkout.path });

const deps = (more: Partial<SetupDeps> = {}): SetupDeps => ({
  ...{ git, place: machine, env: allowlistedEnvironment(process.env) },
  ...{ timeoutMs: 30_000, allowHosts: [], ...more },
});
const node = (script: string) => [process.execPath, '-e', script] as const;
const run = (script: string, more?: Partial<SetupDeps>): Promise<PreparedWorkspace> =>
  setUp(deps(more), node(script), checkout, redact, signal);

/** Commits everything, and answers the commit. */
async function commit(): Promise<CommitId> {
  await inGit('add', '--all');
  await inGit('commit', '--quiet', '-m', 'Example');
  const parsed = parseCommitId((await inGit('rev-parse', 'HEAD')).trim());
  if (!parsed.ok) {
    throw new Error('Expected a commit ID.');
  }
  return parsed.value;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-setup-int-'));
  const path = join(root, 'workspace');
  // Beside the workspace, as a worktree's is, so that emptying one keeps the other.
  const gitDir = join(root, 'repository.git');
  await git.run(
    ['init', '--quiet', '--initial-branch=main', `--separate-git-dir=${gitDir}`, path],
    {
      signal,
    },
  );
  const none = '' as CommitId;
  checkout = { path, gitDir, branch: 'main', baseCommit: none, pipelineCommit: none };
  await writeFile(join(path, 'package.json'), '{}\n');
  await writeFile(join(path, '.gitignore'), 'ignored.txt\n');
  const baseCommit = await commit();
  checkout = { ...checkout, baseCommit, pipelineCommit: baseCommit };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('a setup command', () => {
  it('makes the workspace ready, with a home of its own that is gone after it', async () => {
    const prepared = await run(`
      const fs = require('node:fs');
      fs.writeFileSync('made.json', JSON.stringify([process.env.HOME, process.env.TMPDIR]));
      fs.writeFileSync(process.env.HOME + '/cached', '');
      fs.writeFileSync('package.json', 'changed');`);
    expect(prepared).toMatchObject({ kind: 'ready', setup: { status: 'passed' } });
    expect(prepared).toMatchObject({ setupMade: new Set(['made.json']) });
    expect(await readFile(join(checkout.path, 'package.json'), 'utf8')).toBe('{}\n');
    const [home, temporary] = JSON.parse(
      await readFile(join(checkout.path, 'made.json'), 'utf8'),
    ) as string[];
    expect(home).toBe(temporary);
    expect(home).not.toBe(process.env['HOME']);
    await expect(readdir(home ?? '')).rejects.toThrow('ENOENT');
  });

  it('that fails answers its output without secrets, and each address it was refused', async () => {
    const asks = `
      const { request } = require('node:http');
      const proxy = new URL(process.env.HTTPS_PROXY);
      const ask = (path) => new Promise((done) => {
        const sent = request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path });
        sent.on('connect', (answer) => done(answer.statusCode)).on('error', () => done(0)).end();
      });
      (async () => {
        for (const path of ['files.example.com:443', 'files.example.com:443', '${key}.example.com:443']) {
          console.log('${marker}', '${key}', await ask(path));
        }
        process.exit(7);
      })();`;
    const prepared = await run(asks, { place: contained });
    expect(prepared).toMatchObject({
      kind: 'failed',
      setup: { status: 'failed', exitCode: 7, refusedAddresses: ['files.example.com:443'] },
    });
    const output = prepared.kind === 'failed' ? prepared.setup.outputTail : '';
    expect(output).toBe(`${marker} [redacted] 403\n`.repeat(3));
  });

  it('is stopped at its timeout, and when it prints without end', async () => {
    expect(await run('setInterval(() => {}, 1000)', { timeoutMs: 1_000 })).toMatchObject({
      ...{ kind: 'failed', setup: { status: 'timed_out', refusedAddresses: [] } },
    });
    const flood = `const f = () => process.stdout.write('x'.repeat(1 << 20), f); f();`;
    expect(await run(flood)).toMatchObject({
      ...{ kind: 'failed', setup: { status: 'failed', outputTail: 'x'.repeat(16 * 1024) } },
    });
  }, 60_000);

  it('that cannot start has failed, and says so', async () => {
    const command = [join(root, 'missing')] as const;
    expect(await setUp(deps(), command, checkout, redact, signal)).toMatchObject({
      kind: 'failed',
      setup: { exitCode: null, outputTail: expect.stringContaining('Could not start') as string },
    });
  });

  it('runs anew on the run’s commit alone, without what an agent left', async () => {
    await writeFile(join(checkout.path, 'package.json'), '{ "changed": true }\n');
    await commit();
    await writeFile(join(checkout.path, 'ignored.txt'), key);
    await mkdir(join(checkout.path, 'node_modules'));
    await writeFile(join(checkout.path, 'package.json'), 'not committed');
    const lists = `
      const fs = require('node:fs');
      fs.writeFileSync('seen.json', JSON.stringify([fs.readdirSync('.'), fs.readFileSync('package.json', 'utf8')]));`;
    const prepared = await setUpAnew(deps(), node(lists), checkout, redact, signal);
    expect(prepared.kind).toBe('ready');
    expect(JSON.parse(await readFile(join(checkout.path, 'seen.json'), 'utf8'))).toEqual([
      ['.gitignore', 'package.json'],
      '{ "changed": true }\n',
    ]);
  });
});

describe('why a setup failed', () => {
  it('knows a change to a package.json without a lockfile', async () => {
    const lacks = async (...names: readonly string[]) => {
      for (const name of names) {
        await mkdir(join(checkout.path, name, '..'), { recursive: true });
        await writeFile(join(checkout.path, name), '{ "changed": true }\n');
      }
      const made = await commit();
      const answer = await lacksLockfile(git, checkout, made, signal);
      checkout = { ...checkout, baseCommit: made };
      await writeFile(join(checkout.path, 'next.txt'), made);
      return answer;
    };
    expect(await lacks('packages/a/package.json')).toBe(true);
    expect(await lacks('src/index.js')).toBe(false);
    expect(await lacks('package.json', 'package-lock.json')).toBe(false);
  });

  it('says what to change on a runner that lists no registries, and only there', () => {
    const setup: FailedSetup = {
      ...{ status: 'failed', exitCode: 1, durationMs: 1, outputTail: '' },
      refusedAddresses: [],
    };
    const words = setupFailureWords(deps({ place: contained }), setup, 'before the agent');
    expect(words).toContain('exited with code 1, so the agent was not started.');
    expect(words).toContain('This runner lists no registries');
    expect(words).toContain('setup.allow_hosts');
    expect(words).toContain('CREWBOARD_RUNNER_CONFIG_FILE');
    const listed = deps({ place: contained, allowHosts: ['registry.example.com:443'] });
    for (const other of [listed, deps()]) {
      expect(setupFailureWords(other, setup, 'unchanged work')).not.toContain('registries');
    }
    const longest = setupFailureWords(deps({ place: contained }), setup, { lacksLockfile: true });
    expect(longest).toContain('add the dependency and its lockfile to main');
    expect(longest.length).toBeLessThanOrEqual(maxRunFailureMessageLength);
  });
});
