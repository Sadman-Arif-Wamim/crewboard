import type { Page } from '@playwright/test';
import {
  aFakeApi,
  aFakeEvent,
  aFakeProject,
  aFakeTicket,
  type FakeApi,
} from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
const boardUrl = `/projects/${project.id}`;
const both = aFakeTicket(project, 'in_progress', { title: 'Greet people', labels: ['API', 'bug'] });
const one = aFakeTicket(project, 'ready', { title: 'Log each request', labels: ['bug'] });
const none = aFakeTicket(project, 'ready', { title: 'Write the readme' });

const card = (page: Page, title: string) => page.getByRole('link', { name: title, exact: true });
const filter = (page: Page) => page.getByRole('group', { name: 'Filter by label' });
const isFollowing = (api: FakeApi) =>
  api.requests.some(({ path }) => path.endsWith('/events/stream'));

function aBoard(page: Page) {
  return aFakeApi(page, {
    ...{ signedIn: true, projects: [project], tickets: [both, one, none] },
    events: [aFakeEvent(both, 'ticket.created')],
  });
}

test.describe('filtering the board by label', () => {
  test('shows tickets with every chosen label, says how many it hides, and clears', async ({
    page,
  }) => {
    await aBoard(page);
    await page.goto(boardUrl);
    await expect(filter(page).getByRole('button')).toHaveText(['API', 'bug']);
    await filter(page).getByRole('button', { name: 'bug' }).click();
    await expect(page).toHaveURL(`${boardUrl}?label=bug`);
    await expect(card(page, one.title)).toBeVisible();
    await expect(card(page, none.title)).toHaveCount(0);
    await expect(page.getByRole('status')).toHaveText('1 ticket is hidden.');

    await filter(page).getByRole('button', { name: 'API' }).click();
    await expect(page).toHaveURL(`${boardUrl}?label=bug&label=API`);
    await expect(card(page, both.title)).toBeVisible();
    await expect(card(page, one.title)).toHaveCount(0);
    await expect(page.getByRole('status')).toHaveText('2 tickets are hidden.');

    await page.goBack();
    await expect(page.getByRole('status')).toHaveText('1 ticket is hidden.');
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(page).toHaveURL(boardUrl);
    await expect(card(page, none.title)).toBeVisible();
    await expect(filter(page)).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('');
  });

  test('comes back from the URL, and a label nobody uses any more can be switched off', async ({
    page,
  }) => {
    await aBoard(page);
    await page.goto(`${boardUrl}?label=42`);
    const stale = filter(page).getByRole('button', { name: '42' });
    await expect(stale).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('status')).toHaveText('3 tickets are hidden.');
    await stale.click();
    await expect(page).toHaveURL(boardUrl);
    await expect(card(page, both.title)).toBeVisible();
  });

  test('stays while a ticket’s panel is open and after it closes', async ({ page }) => {
    await aBoard(page);
    await page.goto(`${boardUrl}?label=bug`);
    await card(page, one.title).click();
    await expect(page).toHaveURL(`${boardUrl}/tickets/${one.id}?label=bug`);
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(`${boardUrl}?label=bug`);
    await expect(card(page, one.title)).toBeFocused();
  });

  test('follows live changes, and stays quiet about the cards it hides', async ({ page }) => {
    const api = await aBoard(page);
    await page.goto(boardUrl);
    await expect.poll(() => isFollowing(api)).toBe(true);
    await filter(page).getByRole('button', { name: 'API' }).click();
    await expect(page.getByRole('status')).toHaveText('2 tickets are hidden.');

    // A hidden ticket moves and a shown one follows it. Only the second is announced.
    const at = (ticket: typeof one, status: 'done' | 'in_qa') =>
      aFakeTicket(project, status, {
        ...{ id: ticket.id, key: ticket.key, title: ticket.title, labels: ticket.labels },
      });
    api.state.tickets = [at(both, 'in_qa'), at(one, 'done'), { ...none, labels: ['API'] }];
    api.state.events.push(aFakeEvent(one, 'ticket.done'));
    api.state.events.push(aFakeEvent(both, 'ticket.submitted_for_qa'));
    api.state.events.push(aFakeEvent(none, 'ticket.edited', { payload: { fields: ['labels'] } }));

    await expect(page.locator('p[aria-live="polite"]')).toHaveText(
      `${both.key} “${both.title}” moved to In QA.`,
    );
    // A ticket that gets the label appears.
    await expect(card(page, none.title)).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('1 ticket is hidden.');
  });
});

test.describe('a ticket’s labels', () => {
  test('change from the panel whatever its state, and show on its card', async ({ page }) => {
    const api = await aBoard(page);
    await page.goto(`${boardUrl}/tickets/${both.id}`);
    const labels = page
      .getByRole('dialog', { name: `${both.key} ${both.title}` })
      .getByRole('region', { name: 'Labels' });
    await labels.getByLabel('New label').fill('front/end 50%');
    await page.keyboard.press('Enter');
    await expect(labels.getByRole('listitem')).toContainText(['API', 'bug', 'front/end 50%']);
    await expect(labels.getByLabel('New label')).toBeFocused();
    await expect(labels.getByLabel('New label')).toHaveValue('');
    await labels.getByRole('button', { name: 'Remove bug' }).click();
    await expect(labels.getByRole('listitem')).toHaveCount(2);
    expect(api.state.tickets.find(({ id }) => id === both.id)?.labels).toEqual([
      'API',
      'front/end 50%',
    ]);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('article', { name: both.title })).toContainText('front/end 50%');
    await expect(card(page, both.title)).toHaveAccessibleDescription(/Label: API.*Label: front/);
  });

  test('say what is wrong with one', async ({ page }) => {
    await aBoard(page);
    await page.goto(`${boardUrl}/tickets/${one.id}`);
    const labels = page.getByRole('region', { name: 'Labels' });
    await labels.getByRole('button', { name: 'Add label' }).click();
    await expect(labels.getByRole('alert')).toHaveText('Type a label first.');
    await expect(labels.getByLabel('New label')).toBeFocused();
  });

  test('taking off the label a board is filtered by returns focus to the board', async ({
    page,
  }) => {
    await aBoard(page);
    await page.goto(`${boardUrl}/tickets/${one.id}?label=bug`);
    const labels = page.getByRole('region', { name: 'Labels' });
    await labels.getByRole('button', { name: 'Remove bug' }).click();
    await expect(labels).toContainText('No labels.');
    await page.keyboard.press('Escape');
    // Its card is hidden now, so focus is on the board and not lost.
    await expect(page.getByRole('region', { name: 'Board' })).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('2 tickets are hidden.');
  });
});
