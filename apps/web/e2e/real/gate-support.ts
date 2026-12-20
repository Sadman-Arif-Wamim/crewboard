// What the phase 1 gate needs outside the browser: the Compose stack's services, the demo's brief
// and the API's answers about tickets and runs.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..', '..');
const commandTimeoutMs = 5 * 60_000;

function compose(args: readonly string[], env: Readonly<Record<string, string>>) {
  return spawn('docker', ['compose', '--profile', 'runner', ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env, COMPOSE_FILE: 'deploy/compose/compose.yaml' },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: commandTimeoutMs,
  });
}

/** What a command printed, and a failure that says what it printed if it exits with one. */
function finished(child: ReturnType<typeof compose>, what: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let errors = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) {
        resolve(out);
        return;
      }
      reject(new Error(`${what} failed with ${String(code)}:\n${out}\n${errors}`));
    });
  });
}

/** Runs `docker compose` and answers its standard output. */
export function dockerCompose(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const child = compose(args, env);
  child.stdin.end();
  return finished(child, `docker compose ${args.join(' ')}`);
}

/** Runs a shell script in the runner's container, which already runs agents' code. */
export function inRunner(script: string, ...args: readonly string[]): Promise<string> {
  return dockerCompose(['exec', '-T', 'runner', 'sh', '-ec', script, 'sh', ...args]);
}

/**
 * Copies a project's bare repository from the worker's volume, which runners never mount (ADR
 * 0028), into `folder` in the runner's container. The worker only archives files: git and the
 * project's tests run in the runner.
 */
export async function copyRepositoryToRunner(
  orgId: string,
  projectId: string,
  folder: string,
): Promise<void> {
  await inRunner('mkdir -p "$1"', folder);
  const from = `/var/lib/crewboard/repos/${orgId}`;
  const pack = compose(
    ['exec', '-T', 'worker', 'tar', '-C', from, '-cf', '-', `${projectId}.git`],
    {},
  );
  const unpack = compose(['exec', '-T', 'runner', 'tar', '-C', folder, '-xf', '-'], {});
  pack.stdin.end();
  pack.stdout.pipe(unpack.stdin);
  let packErrors = '';
  pack.stderr.on('data', (chunk: Buffer) => (packErrors += chunk.toString()));
  const packed = new Promise<void>((resolve, reject) => {
    pack.once('error', reject);
    pack.once('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Archiving the repository failed with ${String(code)}:\n${packErrors}`));
    });
  });
  await Promise.all([packed, finished(unpack, 'Unpacking the repository')]);
}

/** The brief of the demo script in docs/demo.md, so what people follow is what CI proves. */
export async function demoBrief(): Promise<string> {
  const demo = await readFile(join(repositoryRoot, 'docs', 'demo.md'), 'utf8');
  const block = /<!-- demo-brief -->\s*```text\r?\n([\s\S]*?)```/.exec(demo)?.[1];
  if (block === undefined) {
    throw new Error('docs/demo.md holds no demo brief.');
  }
  return block.replace(/^ {3}/gm, '').trim();
}

/** Reads the API as the signed-in page does: same origin, with its session cookie. */
export async function read<T>(page: Page, path: string): Promise<T> {
  const answer = await page.evaluate(async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.text() };
  }, path);
  if (answer.status !== 200) {
    throw new Error(`GET ${path} answered ${String(answer.status)}: ${answer.body}`);
  }
  // The server's own answers, in the shapes its OpenAPI description gives them.
  return JSON.parse(answer.body) as T;
}

export interface GateTicket {
  readonly id: string;
  readonly title: string;
  readonly status: string;
}

export interface GateJob {
  readonly stage: string;
  readonly attempt: number;
  readonly status: string;
  readonly outcome?: string;
  readonly trace_url: string | null;
}

/** Where the gate has got to; filled in as it goes, and read to report a failure. */
export interface Progress {
  step: string;
  orgPath?: string;
  projectId?: string;
  briefId?: string;
}

export async function ticketsOf(page: Page, progress: Progress): Promise<readonly GateTicket[]> {
  const { orgPath = '', projectId = '' } = progress;
  const path = `${orgPath}/projects/${projectId}/tickets?limit=50`;
  return (await read<{ items: GateTicket[] }>(page, path)).items;
}

/** The jobs of a ticket's runs, found in its history. */
export async function jobsOfTicket(
  page: Page,
  progress: Progress,
  ticketId: string,
): Promise<readonly GateJob[]> {
  const { orgPath = '', projectId = '' } = progress;
  const history = await read<{ items: { payload: { run_id?: unknown } }[] }>(
    page,
    `${orgPath}/projects/${projectId}/tickets/${ticketId}/events?limit=100`,
  );
  const runIds = new Set(
    history.items.flatMap(({ payload }) =>
      typeof payload.run_id === 'string' ? [payload.run_id] : [],
    ),
  );
  const runs = await Promise.all(
    [...runIds].map((runId) => read<{ jobs: GateJob[] }>(page, `${orgPath}/runs/${runId}`)),
  );
  return runs.flatMap((run) => run.jobs);
}

/** The planner's jobs, once its brief has a run. */
export async function jobsOfPlanner(page: Page, progress: Progress): Promise<readonly GateJob[]> {
  const { orgPath = '', projectId = '', briefId = '' } = progress;
  const brief = await read<{ planner_run_id: string | null }>(
    page,
    `${orgPath}/projects/${projectId}/briefs/${briefId}`,
  );
  if (brief.planner_run_id === null) {
    return [];
  }
  return (await read<{ jobs: GateJob[] }>(page, `${orgPath}/runs/${brief.planner_run_id}`)).jobs;
}

const jobLine = (who: string, job: GateJob) =>
  `  ${who}: stage ${job.stage}, attempt ${String(job.attempt)}, ${job.status} ${job.outcome ?? ''}`;

/**
 * Says where the gate stopped: its step, the board, every job, and the end of the worker's and
 * the runner's logs. Each part is reported even when another cannot be read.
 */
export async function report(page: Page, progress: Progress): Promise<void> {
  const lines = [`The gate stopped at: ${progress.step}`];
  const part = async (name: string, readPart: () => Promise<void>) => {
    try {
      await readPart();
    } catch (error) {
      lines.push(`${name} could not be read: ${String(error)}`);
    }
  };
  if (progress.briefId !== undefined) {
    await part('The planner’s jobs', async () => {
      const jobs = await jobsOfPlanner(page, progress);
      lines.push('Planner:', ...jobs.map((job) => jobLine('brief', job)));
    });
  }
  if (progress.projectId !== undefined) {
    await part('The board', async () => {
      const tickets = await ticketsOf(page, progress);
      lines.push('Board:', ...tickets.map((ticket) => `  ${ticket.status}: ${ticket.title}`));
      lines.push('Jobs:');
      for (const ticket of tickets) {
        const jobs = await jobsOfTicket(page, progress, ticket.id);
        lines.push(...jobs.map((job) => jobLine(ticket.title, job)));
      }
    });
  }
  for (const service of ['worker', 'runner']) {
    await part(`The ${service}’s log`, async () => {
      const log = await dockerCompose(['logs', '--no-color', '--tail=60', service]);
      lines.push(`Last lines of the ${service}:`, log);
    });
  }
  process.stdout.write(`\n${lines.join('\n')}\n`);
}
