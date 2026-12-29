import type { Page } from '@playwright/test';
import { aFakeApi, aFakeProject, aFakeTicket } from '../support/fake-api.ts';
import { aFakeRunJob, fakeMessages, type FakeRun } from '../support/fake-plans.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Greeting service', repository_status: 'ready' });
const building = aFakeTicket(project, 'in_progress', { title: 'Add the greeting endpoint' });
const runId = String(building['run_id']);
const job = aFakeRunJob();
const attack = '<img src=x onerror="window.pwned = true">';

function aRun(): FakeRun {
  return {
    id: runId,
    project_id: project.id,
    subject: {
      ...{ kind: 'ticket', ticket_id: building.id },
      ...{ ticket_key: building.key, ticket_title: building.title },
    },
    jobs: [job],
  };
}

async function aRunPage(page: Page, entries: number, options: { readonly ended?: boolean } = {}) {
  const api = await aFakeApi(page, { signedIn: true, projects: [project], tickets: [building] });
  api.plans.runs.push(aRun());
  api.plans.progress.set(job.id, fakeMessages(entries, attack));
  if (options.ended === true) {
    api.plans.endedJobs.add(job.id);
  }
  return api;
}

const log = (page: Page) => page.getByRole('log', { name: 'Agent session' });

test.describe('the run view', () => {
  test('opens from a ticket that is being built', async ({ page }) => {
    await aRunPage(page, 3);
    await page.goto(`/projects/${project.id}/tickets/${building.id}`);

    await page.getByRole('link', { name: 'Watch the run' }).click();

    await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
    await expect(page.getByRole('heading', { name: `Run ${runId.slice(-8)}` })).toBeVisible();
    await expect(
      page.getByRole('link', { name: `Open the ticket ${building.key}: ${building.title}` }),
    ).toHaveAttribute('href', `/projects/${project.id}/tickets/${building.id}`);
  });

  test('shows the stage, the runner, the time since its lease and a safe link to the trace', async ({
    page,
  }) => {
    await aRunPage(page, 3);
    await page.goto(`/runs/${runId}`);

    const facts = page.locator('.run-facts');
    await expect(facts).toContainText('build');
    await expect(facts).toContainText('Running');
    await expect(facts).toContainText('example-runner');
    await expect(facts).toContainText('sim');
    await expect(facts).toContainText('Version 1');
    await expect(facts).toContainText('Counted when the job ends');
    await expect(facts).toContainText(/\d+ (s|min|h)/);
    const trace = page.getByRole('link', { name: /Open the trace/ });
    await expect(trace).toHaveAttribute(
      'href',
      'http://localhost:16686/trace/4bf92f3577b34da6a3ce929d0e0e4736',
    );
    await expect(trace).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(trace).toHaveAttribute('target', '_blank');
  });

  test('says which engine a waiting job needs, in the run and in its ticket', async ({ page }) => {
    const api = await aRunPage(page, 0);
    api.plans.runs[0] = {
      ...aRun(),
      jobs: [{ ...job, status: 'queued', waiting_for: ['alt-sim'] }],
    };
    await page.goto(`/runs/${runId}`);
    await expect(page.locator('.run-facts')).toContainText('Waiting for a runner with: alt-sim');

    await page.goto(`/projects/${project.id}/tickets/${building.id}`);
    await expect(page.getByRole('dialog')).toContainText('Waiting for a runner with: alt-sim.');
  });

  test('shows what a run used of its limits, why it failed, and both runs of its tests', async ({
    page,
  }) => {
    const api = await aRunPage(page, 2, { ended: true });
    const test = { status: 'failed', exit_code: 1, duration_ms: 2_000, output_tail: attack };
    api.plans.runs[0] = {
      ...aRun(),
      jobs: [
        {
          ...job,
          ...{ status: 'completed', outcome: 'failed', permissions: { allowed: 3, refused: 0 } },
          failure: { reason: 'tests_failed', message: 'The tests failed with exit code 1.' },
          usage: { turn_ms: 723_000, steps: 124, output_bytes: 1_258_291, tokens: null },
          ...{ setup: null, first_test: test, test: { ...test, output_tail: 'not ok 2' } },
          ...{ completed_at: '2027-01-15T08:20:00.000Z', progress_pruned_at: null },
        },
      ],
    };
    await page.goto(`/runs/${runId}`);

    const facts = page.locator('.run-facts');
    await expect(facts).toContainText('The tests failed with exit code 1.');
    await expect(facts).toContainText('12 min 3 s of 60 min');
    await expect(facts).toContainText('124 of 300 steps');
    await expect(facts).toContainText('1.2 of 64 MiB');
    await expect(facts).toContainText('Not reported');
    await expect(page.getByRole('region', { name: 'First run' })).toHaveText(attack);
    await expect(page.getByRole('region', { name: 'Second run' })).toHaveText('not ok 2');
  });

  test('shows why a setup failed, and each address it was refused', async ({ page }) => {
    const api = await aRunPage(page, 0, { ended: true });
    api.plans.runs[0] = {
      ...aRun(),
      jobs: [
        {
          ...job,
          ...{ status: 'completed', outcome: 'failed', permissions: null, usage: null },
          failure: { reason: 'setup_failed', message: 'Example: the setup failed.' },
          setup: {
            ...{ status: 'failed', exit_code: 1, duration_ms: 2_000, output_tail: attack },
            refused_addresses: ['files.example.com:443'],
          },
          ...{ first_test: null, test: null },
          ...{ completed_at: '2027-01-15T08:20:00.000Z', progress_pruned_at: null },
        },
      ],
    };
    await page.goto(`/runs/${runId}`);

    const section = page.getByRole('region', { name: 'Setup', exact: true });
    await expect(section).toContainText('Failed in 2 s with exit code 1');
    await expect(section.getByRole('listitem')).toHaveText([
      'Setup tried to reach files.example.com:443, which this runner does not list.',
    ]);
    await expect(section.getByRole('region', { name: 'Setup output' })).toHaveText(attack);
    await expect(page.getByRole('heading', { name: 'Tests' })).toHaveCount(0);
  });

  test('draws a 2,000-entry session in fewer than 100 rows, following its end', async ({
    page,
  }) => {
    await aRunPage(page, 2_000, { ended: true });
    await page.goto(`/runs/${runId}`);

    await expect(page.getByRole('status').filter({ hasText: 'Ended' })).toBeVisible();
    await expect(log(page).getByText(attack)).toBeVisible();
    expect(await log(page).locator('.run-row').count()).toBeLessThan(100);

    // Scrolling back to the start draws the first entries instead.
    await log(page).evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(log(page).getByText('Step 1', { exact: true })).toBeVisible();
    expect(await log(page).locator('.run-row').count()).toBeLessThan(100);
  });

  test('shows what the agent wrote as text, never as markup', async ({ page }) => {
    await aRunPage(page, 2, { ended: true });
    await page.goto(`/runs/${runId}`);

    await expect(log(page).getByText(attack)).toBeVisible();
    await expect(log(page).locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
  });

  test('shows what the runner refused, and why', async ({ page }) => {
    const api = await aRunPage(page, 0);
    api.plans.progress.set(job.id, [
      {
        seq: 1,
        recorded_at: '2027-01-15T08:01:00.000Z',
        entry: {
          kind: 'permission',
          title: attack,
          tool: 'execute',
          decision: 'refused',
          reason: 'commands_not_allowed',
        },
      },
    ]);
    await page.goto(`/runs/${runId}`);

    await expect(log(page)).toContainText('Refused');
    await expect(log(page)).toContainText(`${attack} (this role may not run commands)`);
  });

  test('says when the run does not exist', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto('/runs/0193a000-0000-7000-8000-0000000000ff');

    await expect(page.getByRole('heading', { name: 'This run doesn’t exist' })).toBeVisible();
  });
});
