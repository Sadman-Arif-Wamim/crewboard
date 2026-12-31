import type { Page } from '@playwright/test';
import { aFakeApi, aFakeProject, aFakeTicket } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });

function column(page: Page, name: string) {
  return page.getByRole('region', { name: new RegExp(`^${name} \\d+ tickets?$`) });
}

function card(page: Page, title: string) {
  // The card shows the lane, blockers and run; its link, the title, names it.
  return page.getByRole('article', { name: title });
}

test.describe('the board', () => {
  test('has one column per state, in order, with counts; empty ones say so', async ({ page }) => {
    await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [
        aFakeTicket(project, 'ready', { title: 'Add a health endpoint' }),
        aFakeTicket(project, 'ready', { title: 'Log each request' }),
        aFakeTicket(project, 'done', { title: 'Create the repository' }),
      ],
    });
    await page.goto(`/projects/${project.id}`);

    const board = page.getByRole('region', { name: 'Board' });
    await expect(board.getByRole('heading', { level: 2 })).toHaveText([
      'Draft 0 tickets',
      'Ready 2 tickets',
      'In progress 0 tickets',
      'In QA 0 tickets',
      'In review 0 tickets',
      'Done 1 ticket',
      'Blocked 0 tickets',
    ]);
    await expect(column(page, 'Ready').getByRole('link')).toHaveCount(2);
    await expect(column(page, 'Draft')).toContainText('No tickets');
    await expect(column(page, 'Done')).toContainText('Create the repository');
  });

  test('shows each card’s key, title, lane, open blockers and active run', async ({ page }) => {
    const done = aFakeTicket(project, 'done', { title: 'Create the repository' });
    const building = aFakeTicket(project, 'in_progress', {
      title: 'Add a health endpoint',
      lane: 'frontend',
      run_id: '0193a000-0000-7000-8000-0000feedbeef',
    });
    const checking = aFakeTicket(project, 'in_qa', {
      title: 'Log each request',
      run_id: '0193a000-0000-7000-8000-00000c0ffee0',
    });
    const waiting = aFakeTicket(project, 'ready', {
      title: 'Show the health on the board',
      blocker_ids: [done.id, building.id, checking.id],
    });
    const free = aFakeTicket(project, 'ready', {
      title: 'Document the health endpoint',
      lane: 'docs',
      blocker_ids: [done.id],
    });
    await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [done, building, checking, waiting, free],
    });
    await page.goto(`/projects/${project.id}`);

    const built = card(page, 'Add a health endpoint');
    await expect(built).toContainText(building.key);
    await expect(built).toContainText('frontend');
    await expect(built).toContainText('Build run · feedbeef');
    // The link names the card by its title alone and describes it with the rest.
    const link = page.getByRole('link', { name: 'Add a health endpoint', exact: true });
    await expect(link).toHaveAccessibleDescription(
      new RegExp(`^${building.key} .*Lane: frontend.*Build run · feedbeef`),
    );
    await expect(card(page, 'Log each request')).toContainText('QA run · 0c0ffee0');

    // Two of its three blockers are not done yet.
    await expect(card(page, 'Show the health on the board')).toContainText('Waits for 2');
    // Its only blocker is done, so it waits for nothing and has no run.
    const ready = card(page, 'Document the health endpoint');
    await expect(ready).toContainText('docs');
    await expect(ready).not.toContainText('Waits for');
    await expect(ready).not.toContainText('run ·');
  });

  test('says on the card what a ticket waits for, and why it is blocked', async ({ page }) => {
    const reason = 'The build stage failed 3 times, the last time because its tests failed.';
    const blocked = aFakeTicket(project, 'blocked', { title: 'Log each request', reason });
    await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [
        blocked,
        aFakeTicket(project, 'in_progress', {
          title: 'Add a health endpoint',
          waiting: { engines: ['alt-sim'] },
        }),
      ],
    });
    await page.goto(`/projects/${project.id}`);
    await expect(card(page, 'Add a health endpoint')).toContainText(
      'Waiting for a runner with: alt-sim',
    );
    await expect(card(page, 'Log each request')).toContainText(reason);

    await page.goto(`/projects/${project.id}/tickets/${blocked.id}`);
    await expect(page.getByRole('dialog').locator('.panel-blocked')).toHaveText(
      `Blocked: ${reason}`,
    );
  });

  test('says when a project has no tickets yet, and offers to write one', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(`/projects/${project.id}`);
    await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible();
    // Beside the way to send a brief, which the text points at.
    await expect(page.getByRole('button', { name: 'New ticket' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'New brief' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Board' })).toHaveCount(0);
  });

  test('shows only the tickets of the project it is about', async ({ page }) => {
    const other = aFakeProject({ name: 'Docs site', repository_status: 'ready' });
    await aFakeApi(page, {
      signedIn: true,
      projects: [project, other],
      tickets: [
        aFakeTicket(project, 'draft', { title: 'Add a health endpoint' }),
        aFakeTicket(other, 'draft', { title: 'Write the landing page' }),
      ],
    });
    await page.goto(`/projects/${project.id}`);
    await expect(card(page, 'Add a health endpoint')).toBeVisible();
    await expect(card(page, 'Write the landing page')).toHaveCount(0);
  });
});
