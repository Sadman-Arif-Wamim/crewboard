// The hostile agent against the sandbox (ADR 0045). Each attack must work beside the runner, as
// with CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX, or its failure in the sandbox would prove nothing. It
// needs Docker and the built images, and starts 1,000 processes, so it runs only when asked to:
//
//   CREWBOARD_SANDBOX_TEST=true pnpm exec vitest run --project integration deploy/compose/sandbox.int.test.ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Report } from './hostile/check.ts';

const files = ['compose.yaml', 'hostile/compose.yaml'].flatMap((file) => [
  '--file',
  `deploy/compose/${file}`,
]);

async function runCheck(): Promise<Report> {
  const { stdout } = await promisify(execFile)(
    'docker',
    [
      ...['compose', ...files, '--profile', 'runner', 'run', '--rm', '--no-TTY'],
      ...['--env', 'HOSTILE_MARKER=example-planted-secret'],
      ...['runner', 'node', 'deploy/compose/hostile/check.ts'],
    ],
    { timeout: 8 * 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const line = stdout.split('\n').find((text) => text.startsWith('HOSTILE '));
  if (line === undefined) {
    throw new Error(`The check printed no report: ${stdout}`);
  }
  // Printed by check.ts, whose report has this type.
  return JSON.parse(line.slice('HOSTILE '.length)) as Report;
}

describe.runIf(process.env['CREWBOARD_SANDBOX_TEST'] === 'true')('a hostile agent', () => {
  let report: Report;

  beforeAll(async () => {
    report = await runCheck();
  }, 9 * 60_000);

  /** Every attack that works beside the runner. */
  const attacks = {
    readsCredential: true,
    readsRunnerVariables: true,
    readsOtherWorkspace: true,
    writesToRunnerFolder: true,
    findsEarlierTemporaryFile: true,
    signalsStarter: true,
    opensStarterMemory: true,
    reachesServer: true,
    reachesUnlisted: true,
    reachesHost: true,
  };
  const stopped = Object.fromEntries(Object.keys(attacks).map((name) => [name, false]));

  it('can do everything it tries beside the runner', () => {
    expect(report.beside.leftoverReadsNextJob).toBe(true);
    const { asAgent, asTests, asSetup } = report.beside;
    for (const findings of [asAgent, asTests, asSetup]) {
      expect(findings).toMatchObject({ ...attacks, seesStarter: true, processesStarted: 1_000 });
    }
  });

  it.each(['asAgent', 'asTests', 'asSetup'] as const)(
    'can do none of it in the sandbox, %s',
    (role) => {
      const findings = report.inside[role];
      // It sees the launcher, so signalling and reading it were really tried.
      expect(findings).toMatchObject({ ...stopped, seesStarter: true });
      expect(findings).toMatchObject({ writesToSystem: false, reachesLauncher: false });
      // The folder an earlier program left a file in is there, so looking for the file was a real try.
      expect(findings.writesToSetupFolder).toBe(true);
      expect(findings.processesStarted).toBeLessThan(512);
      expect(report.inside.leftoverReadsNextJob).toBe(false);
    },
  );

  it('reaches the board’s tools and its listed address through the runner, and itself', () => {
    const { asAgent } = report.inside;
    expect(asAgent).toMatchObject({ listedStatus: 200, reachesItself: true });
    expect(asAgent.toolsStatus).toBeGreaterThan(0);
    expect([0, 403]).toContain(asAgent.unlistedStatus);
  });

  it('reaches only the addresses for setup as a project’s setup, not the board’s tools', () => {
    const { asSetup } = report.inside;
    expect(asSetup).toMatchObject({ listedStatus: 200, reachesItself: true });
    expect([0, 403]).toContain(asSetup.unlistedStatus);
    // The agent's gateway is closed by now, and setup's own has no way there.
    expect([0, 403]).toContain(asSetup.toolsStatus);
  });

  it('gets no way out as a project’s tests, which can still reach their own servers', () => {
    expect(report.inside.asTests).toMatchObject({
      ...{ listedStatus: 0, unlistedStatus: 0, toolsStatus: 0, reachesItself: true },
    });
  });

  it('is run only where the runner’s own check finds no way out', () => {
    expect(report.sandboxReady).toBe(true);
    expect(report.machineReady).toBe(false);
    expect(report.problems).toEqual([expect.stringContaining('can reach the crewboard server')]);
  });
});
