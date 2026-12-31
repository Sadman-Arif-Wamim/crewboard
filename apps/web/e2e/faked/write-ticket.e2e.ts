import type { Page } from '@playwright/test';
import { aFakeApi, aFakeEvent, aFakeProject, aFakeTicket } from '../support/fake-api.ts';
import { expect, tabTo, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
const boardUrl = `/projects/${project.id}`;
const ticketsPath = `/v1/orgs/org-example-1/projects/${project.id}/tickets`;

const newTicket = (page: Page) => page.getByRole('dialog', { name: 'New ticket' });
const panelOf = (page: Page, ticket: { key: string; title: string }) =>
  page.getByRole('dialog', { name: `${ticket.key} ${ticket.title}` });

test.describe('writing a ticket', () => {
  test('goes from an empty board to a Ready ticket, with the keyboard alone', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(boardUrl);
    await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible();
    await tabTo(page, 'New ticket');
    await page.keyboard.press('Enter');

    const dialog = newTicket(page);
    await expect(dialog.getByLabel('Title')).toBeFocused();
    // The dialog says what the agents would lack, and stops saying it once it is there.
    await expect(dialog.getByRole('listitem')).toHaveText([
      'A title.',
      'A description that says what to build.',
      'Acceptance criteria: QA checks the work against each one.',
    ]);
    await page.keyboard.type('Greet people');
    await page.keyboard.press('Tab');
    await page.keyboard.type('Say hello.');
    await page.keyboard.press('Tab');
    await expect(dialog.getByLabel('Acceptance criteria')).toBeFocused();
    await page.keyboard.type('It says hello');
    await page.keyboard.press('Enter');
    await page.keyboard.type('It says the name');
    await expect(dialog.getByText('Nothing is missing.')).toBeVisible();
    await tabTo(page, 'Create draft');
    await page.keyboard.press('Enter');

    // Its panel opens over the board, which already has its card.
    await expect(dialog).toBeHidden();
    const [created] = api.state.tickets;
    if (created === undefined) {
      throw new Error('No ticket was created.');
    }
    const panel = panelOf(page, created);
    await expect(page).toHaveURL(`${boardUrl}/tickets/${created.id}`);
    await expect(panel.getByRole('heading', { name: 'Greet people' })).toBeFocused();
    await expect(
      panel.getByRole('region', { name: 'Acceptance criteria' }).getByRole('listitem'),
    ).toHaveText(['It says hello', 'It says the name']);
    await expect(panel).toContainText('No agent starts on this draft until you mark it Ready.');

    await tabTo(page, 'Mark Ready');
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('dialog', { name: `Mark ${created.key} Ready?` });
    await expect(confirm).toContainText('Agents start on it at once.');
    await expect(confirm).toContainText('Nothing is missing.');
    await tabTo(page, 'Mark Ready');
    await page.keyboard.press('Enter');

    // Its buttons are gone, so focus stays in the panel, on its title.
    await expect(confirm).toBeHidden();
    await expect(panel.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
    await expect(panel.getByRole('heading', { name: 'Greet people' })).toBeFocused();
    await expect(panel.getByRole('region', { name: 'History' })).toContainText('Ready to start');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: /^Ready 1 ticket$/ })).toContainText(
      'Greet people',
    );
  });

  test('says which field is wrong before it sends anything', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(boardUrl);
    await page.getByRole('button', { name: 'New ticket' }).click();
    const dialog = newTicket(page);
    await dialog.getByLabel('Acceptance criteria').fill(`Short\n${'x'.repeat(201)}`);
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(dialog.getByLabel('Title')).toBeFocused();
    await expect(dialog.getByLabel('Title')).toHaveAccessibleDescription(
      'Give the ticket a title.',
    );
    await expect(dialog.getByLabel('Acceptance criteria')).toHaveAccessibleDescription(
      /Keep each criterion to 200 characters\. Number 2 is longer\.$/,
    );
    expect(api.requests.filter(({ method }) => method === 'POST')).toEqual([]);
  });

  test('sends a failed creation again under the same key', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(boardUrl);
    await page.getByRole('button', { name: 'New ticket' }).click();
    const dialog = newTicket(page);
    await dialog.getByLabel('Title').fill('Greet people');
    // The first call gets no answer, so the board can't know whether it arrived. The SDK makes three
    // attempts at each call before it gives up.
    const attemptsPerCall = 3;
    const keys: (string | undefined)[] = [];
    await page.route(
      (url) => url.pathname === ticketsPath,
      async (route) => {
        const request = route.request();
        if (request.method() !== 'POST') {
          await route.fallback();
          return;
        }
        keys.push(request.headers()['idempotency-key']);
        await (keys.length <= attemptsPerCall ? route.abort() : route.fallback());
      },
    );
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Check your connection');
    await expect(dialog.getByLabel('Title')).toHaveValue('Greet people');
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(dialog).toBeHidden();
    expect(keys).toHaveLength(attemptsPerCall + 1);
    expect(new Set(keys).size).toBe(1);
    expect(api.state.tickets).toHaveLength(1);
  });
});

test.describe('a draft', () => {
  const blocker = aFakeTicket(project, 'in_progress', { title: 'Set up the database' });
  const draft = aFakeTicket(project, 'draft', {
    ...{ title: 'Greet people', description: 'Say hello.', blocker_ids: [blocker.id] },
    acceptance_criteria: ['It says hello'],
  });
  const draftUrl = `${boardUrl}/tickets/${draft.id}`;
  const editDialog = (page: Page) => page.getByRole('dialog', { name: `Edit ${draft.key}` });

  const aBoardWithTheDraft = (page: Page) =>
    aFakeApi(page, {
      ...{ signedIn: true, projects: [project], tickets: [blocker, draft] },
      events: [aFakeEvent(draft, 'ticket.created')],
    });

  test('says what it waits for, and its blockers can be edited with its text', async ({ page }) => {
    const api = await aBoardWithTheDraft(page);
    await page.goto(draftUrl);
    const panel = panelOf(page, draft);
    await expect(panel).toContainText(`It then waits until ${blocker.key} is done.`);
    await panel.getByRole('button', { name: 'Edit', exact: true }).click();

    const dialog = editDialog(page);
    await expect(dialog.getByLabel('Title')).toHaveValue('Greet people');
    await expect(dialog.getByLabel('Acceptance criteria')).toHaveValue('It says hello');
    const blockers = dialog.getByRole('list', { name: 'Tickets it waits for' });
    await expect(blockers).toContainText(`${blocker.key} Set up the database`);
    await blockers.getByRole('button', { name: `Remove ${blocker.key}` }).click();
    await expect(blockers).toHaveCount(0);
    // The menu offers it again, and never the ticket itself.
    const menu = dialog.getByRole('combobox', { name: 'Waits for' });
    await expect(menu).toBeFocused();
    await expect(menu.getByRole('option')).toHaveText([
      'Choose a ticket…',
      `${blocker.key} Set up the database`,
    ]);
    await dialog.getByLabel('Lane').selectOption('docs');
    await dialog.getByRole('button', { name: 'Save changes' }).click();

    await expect(dialog).toBeHidden();
    await expect(panel.getByRole('button', { name: 'Edit', exact: true })).toBeFocused();
    await expect(panel).toContainText('It waits for no other ticket.');
    expect(api.state.tickets.find(({ id }) => id === draft.id)).toMatchObject({
      ...{ lane: 'docs', blocker_ids: [], revision: 2, title: 'Greet people' },
    });
  });

  test('keeps your text when somebody was faster, and loads theirs when you ask', async ({
    page,
  }) => {
    const api = await aBoardWithTheDraft(page);
    await page.goto(draftUrl);
    await panelOf(page, draft).getByRole('button', { name: 'Edit', exact: true }).click();
    const dialog = editDialog(page);
    await dialog.getByLabel('Description').fill('My own words.');
    api.state.tickets = [blocker, { ...draft, description: 'Their words.', revision: 2 }];
    await dialog.getByRole('button', { name: 'Save changes' }).click();

    await expect(dialog.getByRole('alert')).toContainText('Somebody changed this ticket');
    await expect(dialog.getByLabel('Description')).toHaveValue('My own words.');
    await dialog.getByRole('button', { name: 'Load the new version' }).click();
    await expect(dialog.getByLabel('Description')).toHaveValue('Their words.');
    await expect(dialog.getByLabel('Title')).toBeFocused();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByLabel('Description').fill('Both our words.');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(panelOf(page, draft)).toContainText('Both our words.');
  });

  test('is not marked Ready with a text you have not seen', async ({ page }) => {
    const api = await aBoardWithTheDraft(page);
    await page.goto(draftUrl);
    await panelOf(page, draft).getByRole('button', { name: 'Mark Ready' }).click();
    const confirm = page.getByRole('dialog', { name: `Mark ${draft.key} Ready?` });
    await expect(confirm).toContainText(`Agents start on it once ${blocker.key} is done.`);
    api.state.tickets = [blocker, { ...draft, description: 'Their words.', revision: 2 }];
    await confirm.getByRole('button', { name: 'Mark Ready' }).click();
    await expect(confirm.getByRole('alert')).toContainText('Somebody changed this ticket');

    await confirm.getByRole('button', { name: 'Cancel' }).click();
    const panel = panelOf(page, draft);
    await expect(panel.getByRole('button', { name: 'Mark Ready' })).toBeFocused();
    await expect(panel).toContainText('Their words.');
    expect(api.state.tickets.find(({ id }) => id === draft.id)?.status).toBe('draft');
  });

  test('Escape closes only the dialog on top', async ({ page }) => {
    await aBoardWithTheDraft(page);
    await page.goto(draftUrl);
    const panel = panelOf(page, draft);
    await panel.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editDialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(editDialog(page)).toBeHidden();
    await expect(panel).toBeVisible();
    await expect(page).toHaveURL(draftUrl);
    await expect(panel.getByRole('button', { name: 'Edit', exact: true })).toBeFocused();
  });
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`the ticket dialog, with motion preference ${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(boardUrl);
    await page.getByRole('button', { name: 'New ticket' }).click();
    await expect(newTicket(page)).toBeVisible();
    // It opens and closes without moving, whatever the person prefers.
    const running = await newTicket(page).evaluate(
      (dialog) => dialog.getAnimations({ subtree: true }).length,
    );
    expect(running).toBe(0);
  });
}
