import type { Page } from '@playwright/test';
import {
  aFakeApi,
  aFakeEvent,
  aFakeMember,
  aFakeProject,
  aFakeTicket,
} from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
const blocker = aFakeTicket(project, 'done', { title: 'Set up the database' });
const ticket = aFakeTicket(project, 'ready', {
  title: 'Add a health endpoint',
  description: 'Answer GET /healthz with 200.',
  blocker_ids: [blocker.id],
});
const dependent = aFakeTicket(project, 'draft', {
  title: 'Show the health on the board',
  blocker_ids: [ticket.id],
});
const tickets = [blocker, ticket, dependent];
const history = [
  aFakeEvent(ticket, 'ticket.created'),
  aFakeEvent(ticket, 'ticket.blocker_added', {
    payload: { blocker_id: blocker.id },
    actor: { kind: 'user', user_id: 'user-example-ben' },
  }),
];
const ben = aFakeMember({ id: 'user-example-ben', display_name: 'Ben Example' });

const panelUrl = (id: string) => `/projects/${project.id}/tickets/${id}`;
const card = (page: Page, title: string) => page.getByRole('link', { name: title, exact: true });
const panel = (page: Page) => page.getByRole('dialog');

async function aBoard(page: Page, events = history) {
  await aFakeApi(page, {
    ...{ signedIn: true, projects: [project], tickets, events },
    otherMembers: [ben],
  });
}

test.describe('the ticket panel', () => {
  test('opens from a card with its own URL, and Escape returns focus to the card', async ({
    page,
  }) => {
    await aBoard(page);
    await page.goto(`/projects/${project.id}`);
    await card(page, ticket.title).click();

    await expect(page).toHaveURL(panelUrl(ticket.id));
    await expect(panel(page)).toBeVisible();
    await expect(panel(page)).toHaveAccessibleName(`${ticket.key} ${ticket.title}`);
    await expect(panel(page).getByRole('heading', { name: ticket.title })).toBeFocused();
    await expect(panel(page).getByText(ticket.key, { exact: true })).toBeVisible();
    await expect(panel(page)).toContainText('Answer GET /healthz with 200.');
    await expect(panel(page)).toContainText('Ready');

    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await expect(page).toHaveURL(`/projects/${project.id}`);
    await expect(card(page, ticket.title)).toBeFocused();
  });

  test('shows what the ticket waits for and what waits for it, as links', async ({ page }) => {
    await aBoard(page);
    await page.goto(panelUrl(ticket.id));
    const dependencies = panel(page).getByRole('region', { name: 'Dependencies' });
    await expect(
      dependencies.getByRole('link', { name: `${blocker.key} Set up the database` }),
    ).toContainText('Done');
    const blocks = dependencies.getByRole('link', { name: /Show the health on the board/ });
    await expect(blocks).toContainText('Draft');

    // Following a link opens that ticket's panel; closing it returns focus to its card. The
    // dependent waits for the ticket it was reached from, and nothing waits for it.
    await blocks.click();
    await expect(page).toHaveURL(panelUrl(dependent.id));
    await expect(panel(page).getByRole('heading', { name: dependent.title })).toBeFocused();
    const itsDependencies = panel(page).getByRole('region', { name: 'Dependencies' });
    await expect(
      itsDependencies.getByRole('link', { name: new RegExp(ticket.title) }),
    ).toContainText('Ready');
    await expect(itsDependencies).toContainText('No ticket waits for it.');
    await panel(page).getByRole('button', { name: 'Close' }).click();
    await expect(card(page, dependent.title)).toBeFocused();
  });

  test('shows the history newest first, naming people, and blockers by key and title', async ({
    page,
  }) => {
    await aBoard(page);
    await page.goto(panelUrl(ticket.id));
    const events = panel(page).getByRole('region', { name: 'History' }).getByRole('listitem');
    await expect(events).toHaveCount(2);
    await expect(events.nth(0)).toContainText(`Now waits for ${blocker.key} “Set up the database”`);
    await expect(events.nth(0)).toContainText('Ben Example');
    await expect(events.nth(1)).toContainText('Created');
    await expect(events.nth(1)).toContainText('You');
    await expect(events.nth(1).locator('time')).toHaveAttribute('datetime', /^\d{4}-/);
  });

  test('names someone who left, and says only that something happened for an unknown event', async ({
    page,
  }) => {
    const actor = { kind: 'user', user_id: 'user-example-cy' } as const;
    await aFakeApi(page, {
      ...{ signedIn: true, projects: [project], tickets },
      events: [
        aFakeEvent(ticket, 'ticket.created', { actor }),
        { ...aFakeEvent(ticket, 'ticket.of_a_newer_release'), is_known: false },
      ],
      formerMembers: [
        { id: actor.user_id, display_name: 'Cy Example', left_at: '2027-01-15T08:30:00.000Z' },
      ],
    });
    await page.goto(panelUrl(ticket.id));
    const events = panel(page).getByRole('region', { name: 'History' }).getByRole('listitem');
    await expect(events.nth(0)).toContainText('Something happened that this version can’t show');
    await expect(events.nth(0)).not.toContainText('ticket.of_a_newer_release');
    await expect(events.nth(1)).toContainText('Cy Example (left)');
  });

  test('survives a reload, and Close then returns focus to the card', async ({ page }) => {
    await aBoard(page);
    await page.goto(panelUrl(ticket.id));
    await expect(panel(page).getByRole('heading', { name: ticket.title })).toBeFocused();
    await page.reload();
    await expect(panel(page).getByRole('heading', { name: ticket.title })).toBeFocused();

    await panel(page).getByRole('button', { name: 'Close' }).click();
    await expect(page).toHaveURL(`/projects/${project.id}`);
    await expect(card(page, ticket.title)).toBeFocused();
  });

  test('shows older events a page at a time', async ({ page }) => {
    const many = Array.from({ length: 60 }, () => aFakeEvent(ticket, 'ticket.blocker_removed'));
    await aBoard(page, many);
    await page.goto(panelUrl(ticket.id));
    const events = panel(page).getByRole('region', { name: 'History' }).getByRole('listitem');
    await expect(events).toHaveCount(50);
    await panel(page).getByRole('button', { name: 'Show older events' }).click();
    await expect(events).toHaveCount(60);
    await expect(panel(page).getByRole('button', { name: 'Show older events' })).toHaveCount(0);
  });

  test('says when the ticket does not exist', async ({ page }) => {
    await aBoard(page);
    await page.goto(panelUrl('0193a000-0000-7000-9000-999999999999'));
    await expect(
      panel(page).getByRole('heading', { name: 'This ticket doesn’t exist' }),
    ).toBeFocused();
  });
});
