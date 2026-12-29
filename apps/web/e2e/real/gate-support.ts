// What the tests that take work through the whole stack share: the Compose stack's services, a
// person with a paired runner and a project, the demo's brief, and the API's answers about tickets
// and runs.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { addVirtualAuthenticator } from '../support/authenticator.ts';
import { expect } from '../support/test.ts';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..', '..');
const commandTimeoutMs = 5 * 60_000;

const stackFiles = ['deploy/compose/compose.yaml'];

const execute = promisify(execFile);

/** git with nothing of this machine's configuration, and an example identity. */
export async function exampleGit(cwd: string, ...args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
  const { stdout } = await execute('git', [...identity, ...args], {
    ...{ cwd, timeout: 30_000 },
    env: {
      ...{ PATH: process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  });
  return stdout.trim();
}

function compose(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  files: readonly string[] = stackFiles,
) {
  const fileArguments = files.flatMap((file) => ['--file', file]);
  return spawn('docker', ['compose', ...fileArguments, '--profile', 'runner', ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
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
  options: { readonly input?: string; readonly files?: readonly string[] } = {},
): Promise<string> {
  const child = compose(args, env, options.files);
  child.stdin.end(options.input ?? '');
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

/** Signs a new person up with a passkey made here and thrown away. */
export async function signUp(page: Page): Promise<void> {
  await addVirtualAuthenticator(page);
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Display name').fill('Robin Example');
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
}

/**
 * Starts the stack's runner for the person's organization and approves its pairing, on the Agents
 * page, where it leaves the browser. Answers the organization's ID.
 */
export async function pairRunner(
  page: Page,
  progress: Progress,
  files: readonly string[] = stackFiles,
): Promise<string> {
  await page.goto('/agents');
  const orgId = (await page.locator('.agents-org-id').innerText()).trim();
  progress.orgPath = `/v1/orgs/${orgId}`;
  // A data folder of its own in the runner's volume, so an earlier run's credential is not reused.
  const runner = {
    CREWBOARD_RUNNER_ORG_ID: orgId,
    CREWBOARD_RUNNER_DATA_DIR: `/var/lib/crewboard-runner/gate-${randomUUID()}`,
  };
  await dockerCompose(['rm', '--stop', '--force', 'runner']);
  await dockerCompose(['up', '--detach', '--build', 'runner'], runner, { files });
  let code = '';
  await expect
    .poll(
      async () => {
        const log = await dockerCompose(['logs', '--no-log-prefix', 'runner']);
        code = /"pairing_code":"([^"]+)"/.exec(log)?.[1] ?? '';
        return code;
      },
      { timeout: 60_000, intervals: [1_000] },
    )
    .not.toBe('');
  await page.getByRole('button', { name: 'Approve runner-1' }).click();
  const approval = page.getByRole('dialog', { name: 'Approve runner' });
  await approval.getByLabel('Code from the runner’s log').fill(code);
  await approval.getByRole('button', { name: 'Approve runner' }).click();
  await expect(page.getByRole('rowheader', { name: 'runner-1' })).toBeVisible({ timeout: 60_000 });
  return orgId;
}

/** Has one engine fill all three roles, set as an admin does on the Agents page. */
export async function useEngineForAllRoles(page: Page, engine: string): Promise<void> {
  const section = page.getByRole('region', { name: 'Engines for each role' });
  await section.getByRole('button', { name: 'Edit engines' }).click();
  for (const role of ['Planner', 'Builder', 'QA']) {
    await section.getByLabel(role).fill(engine);
  }
  await section.getByRole('button', { name: 'Save engines' }).click();
  await expect(section.getByRole('status')).toHaveText('Engines saved.');
}

/** Creates the person's first project, from the Node.js starter. */
export async function createProject(page: Page, progress: Progress, name: string): Promise<string> {
  await page.goto('/board');
  await page.getByRole('button', { name: 'Create project' }).click();
  const creation = page.getByRole('dialog', { name: 'Create project' });
  await creation.getByLabel('Name').fill(name);
  await creation.getByRole('radio', { name: /^Node\.js starter/ }).check();
  await creation.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[^/]+$/);
  const projectId = new URL(page.url()).pathname.split('/')[2] ?? '';
  progress.projectId = projectId;
  return projectId;
}

/** Submits a brief on the project's page, which leaves the browser on the brief's. */
export async function submitBrief(
  page: Page,
  progress: Progress,
  brief: { readonly title: string; readonly text: string },
): Promise<void> {
  const briefs = page.getByRole('region', { name: 'Briefs' });
  await briefs.getByRole('button', { name: 'New brief' }).click({ timeout: 60_000 });
  const dialog = page.getByRole('dialog', { name: 'New brief' });
  await dialog.getByLabel('Title').fill(brief.title);
  await dialog.getByLabel('What should be built?').fill(brief.text);
  await dialog.getByRole('button', { name: 'Submit brief' }).click();
  await expect(page).toHaveURL(/\/briefs\/[^/]+$/);
  progress.briefId = new URL(page.url()).pathname.split('/')[4] ?? '';
}

export interface GateTicket {
  readonly id: string;
  readonly key: string;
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

/**
 * Approves each change as it reaches review, until every ticket is Done, which is merged. Fails when
 * a ticket is blocked or the time is up. Answers how many it approved.
 */
export async function approveUntilDone(
  page: Page,
  progress: Progress,
  timeoutMs: number,
): Promise<number> {
  const approved = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tickets = await ticketsOf(page, progress);
    expect(tickets.filter((ticket) => ticket.status === 'blocked')).toEqual([]);
    if (tickets.length > 0 && tickets.every((ticket) => ticket.status === 'done')) {
      return approved.size;
    }
    expect(Date.now(), 'every ticket is Done in time').toBeLessThan(deadline);
    const waiting = tickets.find(
      (ticket) => ticket.status === 'in_review' && !approved.has(ticket.id),
    );
    if (waiting === undefined) {
      await page.waitForTimeout(1_000);
      continue;
    }
    await page.goto(`/projects/${progress.projectId ?? ''}/tickets/${waiting.id}`);
    const review = page.getByRole('dialog').getByRole('region', { name: 'Review' });
    await review.getByRole('button', { name: 'Approve' }).click({ timeout: 60_000 });
    await expect(review.getByRole('status').filter({ hasText: 'Approved' })).toBeVisible();
    approved.add(waiting.id);
  }
}

const jobLine = (who: string, job: GateJob) =>
  `  ${who}: stage ${job.stage}, attempt ${String(job.attempt)}, ${job.status} ${job.outcome ?? ''}`;

/** Asked for with psql, since the API does not show why a run failed or what its tests printed. */
const failuresQuery = `
SELECT concat(
  'stage ', stage, ', attempt ', attempt, ': ', result->>'reason', ': ', result->>'message', E'\\n',
  result->'test'->>'output_tail'
)
FROM stage_jobs
WHERE project_id = :'project' AND result->>'outcome' = 'failed'
ORDER BY queued_at;
`;

/** Why each failed run of the project failed, with the end of what its tests printed. */
function failuresOf(projectId: string): Promise<string> {
  return dockerCompose(
    [
      ...['exec', '-T', 'postgres', 'sh', '-ec'],
      'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --no-psqlrc --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 --set=project="$1"',
      ...['sh', projectId],
    ],
    {},
    { input: failuresQuery },
  );
}

/**
 * Says where the gate stopped: its step, the board, every job, why jobs failed, and the end of the
 * worker's, the runner's and the sandbox's logs. Each part is reported even when another cannot be
 * read.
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
    const { projectId } = progress;
    await part('Why jobs failed', async () => {
      lines.push('Why jobs failed:', await failuresOf(projectId));
    });
  }
  for (const service of ['worker', 'runner', 'sandbox']) {
    await part(`The ${service}’s log`, async () => {
      const log = await dockerCompose(['logs', '--no-color', '--tail=60', service]);
      lines.push(`Last lines of the ${service}:`, log);
    });
  }
  process.stdout.write(`\n${lines.join('\n')}\n`);
}
