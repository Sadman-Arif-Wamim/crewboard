import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import {
  aFakeApi,
  aFakeEvent,
  aFakeInvite,
  aFakeMember,
  aFakePairing,
  aFakeProject,
  aFakeRunner,
  aFakeSummary,
  aFakeTicket,
  aLinkToken,
  exampleOrganizations,
} from '../support/fake-api.ts';
import { aFakeBrief, aFakeRunJob, fakeMessages } from '../support/fake-plans.ts';
import { expect, test } from '../support/test.ts';

async function expectNoAxeViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const summary = results.violations.map((violation) => ({
    rule: violation.id,
    impact: violation.impact,
    targets: violation.nodes.map((node) => node.target.join(' ')),
  }));
  expect(summary).toEqual([]);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`accessibility in the ${colorScheme} theme`, () => {
    test.use({ colorScheme });

    test('the sign-in and account steps', async ({ page }) => {
      await aFakeApi(page);
      await page.goto('/sign-in');
      await expect(page.locator('html')).toHaveClass(colorScheme === 'dark' ? /dark/ : /^$/);
      await expect(page.getByRole('heading', { name: 'Sign in to crewboard' })).toBeVisible();
      await expectNoAxeViolations(page);

      await page.getByRole('button', { name: 'Create an account' }).click();
      await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('an error message on the sign-in page', async ({ page }) => {
      await aFakeApi(page);
      await page.goto('/sign-in');
      await page.getByRole('button', { name: 'Create an account' }).click();
      await page.getByLabel('Display name').fill('Example Person');
      await page.evaluate(() => {
        // As if the person closed the browser's passkey prompt.
        Object.defineProperty(navigator.credentials, 'create', {
          value: () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')),
        });
      });
      await page.getByRole('button', { name: 'Create a passkey' }).click();
      await expect(page.getByRole('alert')).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('the organization chooser', async ({ page }) => {
      const { example, demo } = exampleOrganizations;
      await aFakeApi(page, { signedIn: true, organizations: [example, demo] });
      await page.goto('/choose-organization');
      await expect(page.getByRole('heading', { name: 'Choose an organization' })).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('the page of someone in no organization', async ({ page }) => {
      await aFakeApi(page, { signedIn: true, organizations: [] });
      await page.goto('/choose-organization');
      await expect(
        page.getByRole('heading', { name: 'You’re not in an organization' }),
      ).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('the members page and its dialogs', async ({ page }) => {
      const ben = aFakeMember({ display_name: 'Ben Example', role: 'admin' });
      await aFakeApi(page, {
        signedIn: true,
        otherMembers: [ben],
        runners: [aFakeRunner({ name: 'laptop', approved_by: ben.id })],
      });
      await page.goto('/members');
      await expect(page.getByRole('row', { name: /Ben Example/ })).toBeVisible();
      await expectNoAxeViolations(page);

      await page.getByRole('button', { name: 'Make member… Ben Example' }).click();
      const role = page.getByRole('dialog', { name: 'Make member' });
      await expect(role).toBeVisible();
      await expectNoAxeViolations(page);
      await role.getByRole('button', { name: 'Cancel' }).click();

      await page.getByRole('button', { name: 'Remove… Ben Example' }).click();
      await expect(page.getByRole('dialog', { name: 'Remove member' })).toContainText('laptop');
      await expectNoAxeViolations(page);
    });

    test('the invites, and every step of joining with one', async ({ page }) => {
      const token = aLinkToken();
      const api = await aFakeApi(page, {
        signedIn: true,
        invites: [aFakeInvite()],
        links: new Map([
          [
            token,
            { organization: { id: 'org-demo-2', name: 'Demo Labs' }, invited_by: 'Ben Example' },
          ],
        ]),
      });
      await page.goto('/members');
      await page.getByRole('button', { name: 'Create invite link' }).click();
      await expect(page.getByLabel('New invite link')).toBeVisible();
      await expectNoAxeViolations(page);

      await page.goto(`/join#${token}`);
      await expect(page.getByText('You’ll join as Ada Example.')).toBeVisible();
      await expectNoAxeViolations(page);
      await page.getByRole('button', { name: 'Switch account' }).click();
      await expect(page.getByLabel('Display name')).toBeVisible();
      await expectNoAxeViolations(page);
      api.state.links.delete(token);
      await page.reload();
      await expect(
        page.getByRole('heading', { name: 'This invite link can’t be used' }),
      ).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('the board and the agents page', async ({ page }) => {
      await aFakeApi(page, { signedIn: true });
      await page.goto('/board');
      await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
      await expectNoAxeViolations(page);

      await page.getByRole('link', { name: 'Agents and runs' }).click();
      await expect(page.getByText('No runners are paired yet.')).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('the agents page with runners and a request, and its two dialogs', async ({ page }) => {
      await aFakeApi(page, {
        signedIn: true,
        pairings: [aFakePairing({ name: 'build-box' })],
        runners: [
          aFakeRunner({ name: 'laptop' }),
          aFakeRunner({ name: 'old-server', status: 'offline' }),
          aFakeRunner({
            name: 'build-server',
            status: 'working',
            current_job: {
              id: '0193a000-0000-7000-d000-000000000002',
              project_id: 'project-example-1',
              ticket_id: 'ticket-example-1',
              ticket_key: 'DEMO-1',
              ticket_title: 'Add a health endpoint',
              stage: 'build',
              lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        ],
      });
      await page.goto('/agents');
      await expect(page.getByRole('row', { name: /old-server/ })).toBeVisible();
      await expectNoAxeViolations(page);

      await page.getByRole('button', { name: 'Approve build-box' }).click();
      const approve = page.getByRole('dialog', { name: 'Approve runner' });
      await approve.getByRole('button', { name: 'Approve runner' }).click();
      await expect(approve.getByLabel('Code from the runner’s log')).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');

      await page.getByRole('button', { name: 'Revoke laptop' }).click();
      await expect(page.getByRole('dialog', { name: 'Revoke runner' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');

      await page.getByRole('button', { name: 'Edit engines' }).click();
      await page.getByLabel('Builder').fill('');
      await page.getByRole('button', { name: 'Save engines' }).click();
      await expect(page.getByLabel('Builder')).toHaveAttribute('aria-invalid', 'true');
      await expectNoAxeViolations(page);
    });

    test('the create-project dialog, with and without an error', async ({ page }) => {
      await aFakeApi(page, { signedIn: true });
      await page.goto('/board');
      await page.getByRole('button', { name: 'Create project' }).click();
      const dialog = page.getByRole('dialog', { name: 'Create project' });
      await expect(dialog.getByRole('radio', { name: /^Node\.js starter/ })).toBeVisible();
      await expectNoAxeViolations(page);

      await dialog.getByRole('button', { name: 'Create project' }).click();
      await expect(dialog.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
      await expectNoAxeViolations(page);
    });

    test('a project whose tests crewboard does not run', async ({ page }) => {
      const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
      const api = await aFakeApi(page, { signedIn: true, projects: [project] });
      api.state.summaries.set(project.id, aFakeSummary());
      await page.goto(`/projects/${project.id}`);
      const advice = page.getByRole('region', { name: /^crewboard runs another test command/ });
      await advice.getByText('.crewboard/pipeline.json').click();
      await expect(advice.getByText('"version": 1')).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('a project list with one project setting up', async ({ page }) => {
      const ready = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
      await aFakeApi(page, {
        signedIn: true,
        projects: [ready, aFakeProject({ name: 'Docs site' })],
      });
      await page.goto(`/projects/${ready.id}`);
      await expect(page.getByRole('link', { name: /^Docs site/ })).toContainText('Setting up');
      await expectNoAxeViolations(page);

      await page.getByRole('link', { name: /^Docs site/ }).click();
      await expect(page.getByRole('heading', { name: 'Setting up the repository' })).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('a project waiting for its repository, after a failed import', async ({ page }) => {
      const requested = '2027-01-15T08:00:00.000Z';
      const project = aFakeProject({
        name: 'Checkout service',
        import: {
          max_bytes: 1024 * 1024,
          allowed_hosts: ['git.example.com'],
          attempt: {
            ...{ id: 'import-1', status: 'failed', phase: null, bytes: 1, reason: 'redirected' },
            url: 'https://git.example.com/team/project.git',
            ...{ message: 'Example.', requested_at: requested, ended_at: requested },
          },
        },
      });
      await aFakeApi(page, { signedIn: true, projects: [project] });
      await page.goto(`/projects/${project.id}`);
      await expect(page.getByRole('heading', { name: 'Import a repository' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.getByRole('button', { name: 'Import from address' }).click();
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveCount(2);
      await expectNoAxeViolations(page);
    });

    test('a board with cards of every kind and empty columns', async ({ page }) => {
      const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
      const done = aFakeTicket(project, 'done', { title: 'Create the repository' });
      await aFakeApi(page, {
        signedIn: true,
        projects: [project],
        tickets: [
          done,
          aFakeTicket(project, 'ready', { title: 'Log each request', blocker_ids: ['elsewhere'] }),
          aFakeTicket(project, 'in_progress', { title: 'Add a health endpoint', lane: 'frontend' }),
          aFakeTicket(project, 'in_qa', { title: 'Rate-limit sign-in', blocker_ids: [done.id] }),
        ],
      });
      await page.goto(`/projects/${project.id}`);
      await expect(page.getByRole('link', { name: 'Add a health endpoint' })).toBeVisible();
      await expectNoAxeViolations(page);

      // With a card focused, so the focus ring is checked too.
      await page.getByRole('link', { name: 'Log each request' }).focus();
      await expectNoAxeViolations(page);
    });

    test('an open ticket panel with dependencies and history', async ({ page }) => {
      const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
      const blocker = aFakeTicket(project, 'in_progress', { title: 'Set up the database' });
      const ticket = aFakeTicket(project, 'blocked', {
        title: 'Add a health endpoint',
        description: 'Answer GET /healthz with 200.',
        blocker_ids: [blocker.id],
      });
      await aFakeApi(page, {
        signedIn: true,
        projects: [project],
        tickets: [blocker, ticket],
        events: [
          aFakeEvent(ticket, 'ticket.created'),
          aFakeEvent(ticket, 'ticket.blocker_added', { payload: { blocker_id: blocker.id } }),
        ],
      });
      await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
      await expect(page.getByRole('dialog')).toContainText('Now waits for');
      await expectNoAxeViolations(page);
    });

    test('writing a ticket, its draft’s panel, and marking it Ready', async ({ page }) => {
      const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
      const blocker = aFakeTicket(project, 'ready', { title: 'Set up the database' });
      const draft = aFakeTicket(project, 'draft', {
        ...{ title: 'Add a health endpoint', labels: ['API', 'bug'], blocker_ids: [blocker.id] },
        acceptance_criteria: ['GET /healthz answers 200.'],
      });
      await aFakeApi(page, { signedIn: true, projects: [project], tickets: [blocker, draft] });
      await page.goto(`/projects/${project.id}?label=bug`);
      await expect(page.getByRole('status')).toHaveText('1 ticket is hidden.');
      await expectNoAxeViolations(page);

      await page.getByRole('button', { name: 'New ticket' }).click();
      const dialog = page.getByRole('dialog', { name: 'New ticket' });
      await dialog.getByRole('button', { name: 'Create draft' }).click();
      await expect(dialog.getByText('Give the ticket a title.')).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');

      await page.getByRole('link', { name: 'Add a health endpoint' }).click();
      const panel = page.getByRole('dialog', { name: `${draft.key} ${draft.title}` });
      await expect(panel.getByRole('region', { name: 'Acceptance criteria' })).toBeVisible();
      await expectNoAxeViolations(page);
      await panel.getByRole('button', { name: 'Mark Ready' }).click();
      await expect(page.getByRole('dialog', { name: `Mark ${draft.key} Ready?` })).toBeVisible();
      await expectNoAxeViolations(page);
    });

    test('a brief with its plan and the planner’s session', async ({ page }) => {
      const project = aFakeProject({ name: 'Greeting service', repository_status: 'ready' });
      const api = await aFakeApi(page, { signedIn: true, projects: [project] });
      const brief = aFakeBrief(project.id, {
        status: 'proposed',
        latest_proposal_id: 'proposal-1',
      });
      const runId = '0193c000-0000-7000-8000-00000000a001';
      const job = aFakeRunJob({ stage: 'plan' });
      const tests = { exit_code: 1, duration_ms: 2_000, output_tail: 'not ok 1' };
      const ended = aFakeRunJob({
        ...{ id: '0193c000-0000-7000-8000-000000000002', stage: 'qa', status: 'completed' },
        ...{ outcome: 'succeeded', permissions: null, failure: null, progress_pruned_at: null },
        usage: { turn_ms: 723_000, steps: 124, output_bytes: 1_258_291, tokens: null },
        setup: {
          ...{ ...tests, status: 'failed', output_tail: 'npm error 403' },
          refused_addresses: ['files.example.com:443'],
        },
        first_test: { ...tests, status: 'failed' },
        test: { ...tests, status: 'passed', exit_code: null },
        completed_at: '2027-01-15T08:20:00.000Z',
      });
      api.plans.briefs.push(brief);
      api.plans.plannerRuns.set(brief.id, runId);
      api.plans.runs.push({
        id: runId,
        project_id: project.id,
        subject: { kind: 'brief', brief_id: brief.id },
        jobs: [job],
      });
      const checkRunId = '0193c000-0000-7000-8000-00000000a002';
      api.plans.runs.push({
        ...{ id: checkRunId, project_id: project.id, jobs: [ended] },
        subject: {
          ...{ kind: 'ticket', ticket_id: 'ticket-example-1' },
          ...{ ticket_key: 'DEMO-1', ticket_title: 'Add a health endpoint' },
        },
      });
      api.plans.progress.set(job.id, fakeMessages(30));
      api.plans.endedJobs.add(job.id);
      api.plans.proposals.set(brief.id, {
        id: 'proposal-1',
        number: 1,
        run_id: runId,
        proposed_at: '2027-01-15T08:30:00.000Z',
        tickets: [
          {
            key: 'api',
            title: 'Add the endpoint',
            description: '',
            lane: 'backend',
            blocked_by: [],
          },
          { key: 'page', title: 'Show it', description: '', lane: 'frontend', blocked_by: ['api'] },
        ],
      });
      await page.goto(`/projects/${project.id}/briefs/${brief.id}`);
      await expect(page.getByText('Waits for: Add the endpoint')).toBeVisible();
      await expect(page.getByRole('log', { name: 'Planner session' })).toContainText('Step 30');
      await expectNoAxeViolations(page);

      await page.getByRole('button', { name: 'Reject plan' }).click();
      await page.getByRole('button', { name: 'Send rejection' }).click();
      await expect(page.getByText('Say why, so the next brief can do better.')).toBeVisible();
      await expectNoAxeViolations(page);

      await page.getByRole('link', { name: 'Open the planner run' }).click();
      await expect(page.getByRole('log', { name: 'Agent session' })).toContainText('Step 30');
      await expectNoAxeViolations(page);

      await page.goto(`/runs/${checkRunId}`);
      await expect(page.getByRole('region', { name: 'Second run' })).toHaveText('not ok 1');
      await expectNoAxeViolations(page);
    });

    test('a page that does not exist', async ({ page }) => {
      await aFakeApi(page);
      await page.goto('/no-such-page');
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await expectNoAxeViolations(page);
    });
  });
}
