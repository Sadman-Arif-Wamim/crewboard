// A project's setup in the real sandbox (ADR 0054): installed from a registry of the test's own, kept
// from everything else, and bounded. It needs Docker and the built images, so it runs only when asked:
//
//   CREWBOARD_SANDBOX_TEST=true pnpm exec vitest run --project integration deploy/compose/dependencies.int.test.ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Report } from './dependencies/check.ts';

const files = ['compose.yaml', 'dependencies/compose.yaml'].flatMap((file) => [
  '--file',
  `deploy/compose/${file}`,
]);
/** In the runner's own variables, where no setup may find it. */
const secret = 'example-planted-secret';
const marker = 'example-harmless-marker';
const setupFolder = '/var/lib/crewboard-setup';

async function compose(...args: readonly string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(
    'docker',
    ['compose', ...files, '--profile', 'runner', ...args],
    {
      ...{ timeout: 8 * 60_000, maxBuffer: 16 * 1024 * 1024 },
      // 256 MiB, so that a program goes past it in seconds.
      env: { ...process.env, CREWBOARD_SANDBOX_MAX_DISK_BYTES: '268435456' },
    },
  );
  return stdout;
}

/** Runs a shell command as the programs' user, beside the setup folder's volume. */
const besideVolume = (script: string) =>
  compose(
    ...['run', '--rm', '--no-TTY', '--no-deps', '--user', 'node', '--entrypoint', 'sh'],
    ...['sandbox', '-c', script],
  );

describe.runIf(process.env['CREWBOARD_SANDBOX_TEST'] === 'true')('a project’s setup', () => {
  let report: Report;

  beforeAll(async () => {
    await compose('up', '--detach', '--wait', 'registry', 'sandbox');
    const stdout = await compose(
      ...['run', '--rm', '--no-TTY', '--env', `EXAMPLE_SECRET=${secret}`],
      ...['runner', 'node', 'deploy/compose/dependencies/check.ts'],
    );
    const line = stdout.split('\n').find((text) => text.startsWith('DEPENDENCIES '));
    if (line === undefined) {
      throw new Error(`The check printed no report: ${stdout}`);
    }
    // Printed by check.ts, whose report has this type.
    report = JSON.parse(line.slice('DEPENDENCIES '.length)) as Report;
  }, 9 * 60_000);

  afterAll(async () => {
    // It says when the sandbox stopped a program or started afresh, which the report cannot.
    process.stdout.write(await compose('logs', '--no-color', 'sandbox', 'registry'));
    await compose('rm', '--stop', '--force', 'registry', 'sandbox');
  }, 60_000);

  it('installs a dependency for the tests, before and after the run’s commit', () => {
    expect(report.sandboxReady).toBe(true);
    // First, so that a failure says what npm printed and what the runner logged.
    expect(report.whyAgainFailed).toEqual([]);
    expect(report.setups).toEqual(['ready', 'ready']);
    expect(report.tests).toEqual(['passed', 'passed']);
  });

  it('leaves nothing of what it installed in the commit, though nothing ignores it', () => {
    expect(report.setupMade).toEqual(['node_modules']);
    expect(report.filesChanged).toBe(1);
  });

  it('reaches the registry alone, which no agent and no test can', () => {
    const { asSetup, asAgent, asTests } = report;
    expect(asSetup).toMatchObject({ registry: 200, self: 200 });
    expect([0, 403]).toContain(asSetup.server);
    expect(asAgent).toMatchObject({ server: 200, self: 200 });
    expect([0, 403]).toContain(asAgent.registry);
    expect(asTests).toEqual({ registry: 0, server: 0, self: 200 });
  });

  it('fails without a registry, naming what it asked for and the setting to change', () => {
    expect(report.refused).toMatchObject({
      status: 'failed',
      refusedAddresses: ['registry:4873'],
      words: expect.stringMatching(/lists no registries.*setup\.allow_hosts/) as string,
    });
  });

  it('needs no registry when there is nothing to install', () => {
    expect(report.nothingToInstall).toEqual({ kind: 'ready', output: '' });
  });

  it('gets its own variables and none of the runner’s', () => {
    const [first] = report.left;
    expect(first?.env).toMatchObject({ EXAMPLE_MARKER: marker, HOME: setupFolder });
    expect(first?.env).toMatchObject({ TMPDIR: setupFolder });
    expect(JSON.stringify(first?.env)).not.toContain(secret);
    expect(Object.keys(first?.env ?? {}).filter((name) => name.startsWith('CREWBOARD_'))).toEqual(
      [],
    );
  });

  it('leaves no file that a later setup or agent can read', () => {
    expect(report.left).toHaveLength(3);
    for (const { before, after } of report.left) {
      expect(after).toEqual([marker, marker]);
      expect(before).toEqual([null, null]);
    }
  });

  it('is stopped, as any program is, once its files take too much disk', () => {
    expect(report.filled).toHaveLength(2);
    for (const { kind, outputTail } of report.filled) {
      expect(kind).toBe('exited');
      expect(outputTail).toContain(marker);
      expect(outputTail).toMatch(/Stopped: the job's files take [\d.]+ GiB, and at most 0\.3 GiB/);
    }
  });

  it('leaves nothing behind when the sandbox is killed in the middle of it', async () => {
    await compose('kill', 'sandbox');
    // The volume as a setup that was cut off leaves it.
    await besideVolume(`echo ${marker} > ${setupFolder}/left`);
    expect(await besideVolume(`cat ${setupFolder}/left`)).toContain(marker);
    await compose('up', '--detach', '--wait', 'sandbox');
    expect((await compose('exec', '-T', 'sandbox', 'ls', '-A', setupFolder)).trim()).toBe('');
  }, 120_000);
});
