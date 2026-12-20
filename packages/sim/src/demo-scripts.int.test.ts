// The demo's scripts against the seed they are written for: each build's writes, applied in the
// plan's order to a copy of the Node.js starter, leave its tests passing, and the one first attempt
// meant to fail does.
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { builtInScripts } from './built-in-scripts.ts';
import { stepsFor, type ScriptStep, type SessionScript } from './script.ts';

const seed = fileURLToPath(new URL('../../../apps/worker/seeds/node-starter/', import.meta.url));

const scripts = builtInScripts();

function scriptNamed(id: string): SessionScript {
  const script = scripts.get(id);
  if (script === undefined) {
    throw new Error(`No script ${id}.`);
  }
  return script;
}

interface PlannedTicket {
  readonly key: string;
  readonly description: string;
  readonly blocked_by: readonly string[];
}

function plannedTickets(): readonly PlannedTicket[] {
  const step = scriptNamed('demo-plan').steps.find((next) => next.kind === 'call_tool');
  if (step?.kind !== 'call_tool') {
    throw new Error('The planner proposes nothing.');
  }
  // The plan is this repository's own data, which the tests below read as the board would.
  return step.arguments['tickets'] as unknown as readonly PlannedTicket[];
}

function scriptOf(ticket: PlannedTicket): SessionScript {
  return scriptNamed(/^script: (\S+)$/m.exec(ticket.description)?.[1] ?? '');
}

async function apply(folder: string, steps: readonly ScriptStep[]): Promise<void> {
  for (const step of steps) {
    if (step.kind === 'write_file') {
      await mkdir(dirname(join(folder, step.path)), { recursive: true });
      await writeFile(join(folder, step.path), step.content);
    }
  }
}

function testsExitCode(cwd: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test'], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '' },
      stdio: 'ignore',
      signal: AbortSignal.timeout(60_000),
    });
    child.on('error', reject);
    child.on('close', resolve);
  });
}

describe('the demo scripts', () => {
  it('plan five tickets, each waiting only for tickets listed before it', () => {
    const tickets = plannedTickets();
    expect(tickets).toHaveLength(5);
    const earlier = new Set<string>();
    for (const ticket of tickets) {
      expect(ticket.blocked_by.filter((key) => !earlier.has(key))).toEqual([]);
      earlier.add(ticket.key);
    }
  });

  it('write nothing when they check a ticket', () => {
    for (const ticket of plannedTickets()) {
      const steps = stepsFor(scriptOf(ticket), { stage: 'qa', attempt: 1 });
      expect(steps.filter((step) => step.kind === 'write_file')).toEqual([]);
    }
  });

  it('pass the seed’s tests in order, with one first attempt that fails', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'crewboard-demo-'));
    try {
      await cp(seed, folder, { recursive: true });
      const failedFirst: string[] = [];
      for (const ticket of plannedTickets()) {
        const script = scriptOf(ticket);
        await apply(folder, stepsFor(script, { stage: 'build', attempt: 1 }));
        if ((await testsExitCode(folder)) !== 0) {
          failedFirst.push(ticket.key);
          await apply(folder, stepsFor(script, { stage: 'build', attempt: 2 }));
          expect(await testsExitCode(folder), ticket.key).toBe(0);
        }
      }
      expect(failedFirst).toEqual(['names']);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 120_000);
});
