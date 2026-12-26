// An imported project with a dependency, through the real stack (ADR 0054): it has no pipeline file,
// so its lockfile has the runner install it with `npm ci` before the agent and before the tests. The
// one package comes from a registry the test's Compose file adds, and nothing from the internet.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '../support/test.ts';
import {
  approveUntilDone,
  dockerCompose,
  exampleGit as git,
  pairRunner,
  read,
  report,
  signUp,
  submitBrief,
  ticketsOf,
  type Progress,
} from './gate-support.ts';

const files = ['deploy/compose/compose.yaml', 'deploy/compose/dependencies/compose.yaml'];
/** Writes the project that the registry of `files` has the one dependency of. */
const projectWriter = join(
  ...([import.meta.dirname, '..', '..', '..', '..'] as const),
  'deploy/compose/dependencies/project.ts',
);
const pipelineTimeoutMs = 5 * 60_000;
const progress: Progress = { step: 'starting' };
let folder: string;

test.beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-dependencies-'));
});

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await report(page, progress);
  }
  const services = ['runner', 'sandbox', 'registry'];
  await dockerCompose(['rm', '--stop', '--force', ...services], {}, { files });
  await rm(folder, { recursive: true, force: true });
});

interface Job {
  readonly stage: string;
  readonly setup?: { readonly status: string } | null;
  readonly test?: { readonly status: string } | null;
}

test('an imported project’s dependency is installed, and its tests pass', async ({ page }) => {
  test.setTimeout(10 * 60_000);
  progress.step = 'making the repository';
  const source = join(folder, 'source');
  await git(folder, 'init', '--quiet', '--initial-branch=main', source);
  await promisify(execFile)(process.execPath, [projectWriter, source], { timeout: 30_000 });
  await git(source, 'add', '--all');
  await git(source, 'commit', '--quiet', '--message', 'Example');
  const bundle = join(folder, 'project.bundle');
  await git(source, 'bundle', 'create', '--quiet', bundle, 'HEAD', 'main');

  progress.step = 'signing up';
  await signUp(page);
  progress.step = 'pairing the runner';
  await pairRunner(page, progress, files);

  progress.step = 'importing the project';
  await page.goto('/board');
  await page.getByRole('button', { name: 'Create project' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create project' });
  await dialog.getByLabel('Name').fill('Imported project');
  await dialog.getByRole('radio', { name: /^Import a repository/ }).check();
  await dialog.getByRole('button', { name: 'Create project' }).click();
  const panel = page.getByRole('region', { name: 'Import a repository' });
  // The runner says that it lists a registry with its first claim.
  await expect(panel).toContainText('Your runners install dependencies', { timeout: 30_000 });
  await panel.getByLabel('Bundle file').setInputFiles(bundle);
  await panel.getByRole('button', { name: 'Import' }).click();
  await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible({
    timeout: 60_000,
  });
  progress.projectId = new URL(page.url()).pathname.split('/')[2] ?? '';

  progress.step = 'submitting the brief';
  await submitBrief(page, progress, {
    title: 'Greet people',
    text: 'Add a greeting.\n\nscript: plan-greeting',
  });
  progress.step = 'approving the plan';
  await page.getByRole('button', { name: 'Approve plan' }).click({ timeout: 90_000 });
  await expect(page.getByRole('link', { name: 'See the tickets on the board' })).toBeVisible();
  progress.step = 'approving the change once it reaches review';
  expect(await approveUntilDone(page, progress, pipelineTimeoutMs)).toBe(1);

  progress.step = 'checking the runs';
  const [ticket] = await ticketsOf(page, progress);
  const { orgPath = '', projectId = '' } = progress;
  const history = await read<{ items: { payload: { run_id?: string } }[] }>(
    page,
    `${orgPath}/projects/${projectId}/tickets/${ticket?.id ?? ''}/events?limit=100`,
  );
  const runIds = new Set(history.items.flatMap(({ payload }) => payload.run_id ?? []));
  const jobs: Job[] = [];
  let shownRun = '';
  for (const runId of runIds) {
    const run = await read<{ jobs: Job[] }>(page, `${orgPath}/runs/${runId}`);
    jobs.push(...run.jobs);
    shownRun = run.jobs.some(({ stage }) => stage === 'build') ? runId : shownRun;
  }
  for (const stage of ['build', 'qa']) {
    const ofStage = jobs.filter((job) => job.stage === stage);
    expect(ofStage).toMatchObject([{ setup: { status: 'passed' }, test: { status: 'passed' } }]);
  }
  await page.goto(`/runs/${shownRun}`);
  // One for each stage that has an agent.
  const setups = page.getByRole('region', { name: 'Setup', exact: true });
  await expect(setups.first()).toContainText('Ran in');

  progress.step = 'downloading main';
  await page.goto(`/projects/${projectId}`);
  const downloading = page.waitForEvent('download');
  await page.getByRole('link', { name: /^Download main/ }).click();
  const saved = join(folder, 'saved.bundle');
  await (await downloading).saveAs(saved);
  const clone = join(folder, 'clone');
  await git(folder, 'clone', '--quiet', saved, clone);
  // The agent's file, and nothing that was installed, though the project ignores nothing.
  const filesOf = async (repository: string) =>
    (await git(repository, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n');
  expect((await filesOf(clone)).toSorted()).toEqual(
    [...(await filesOf(source)), 'src/greeting.js'].toSorted(),
  );
});
