import type { Page } from '@playwright/test';
import {
  aFakeApi,
  aFakeEvent,
  aFakePairing,
  aFakeProject,
  aFakeTicket,
} from '../support/fake-api.ts';
import { aFakeBrief } from '../support/fake-plans.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });

/** Holds back every request whose path matches, until the returned function is called. */
async function holdBack(page: Page, path: RegExp): Promise<() => void> {
  const held = Promise.withResolvers<undefined>();
  await page.route(
    (url) => path.test(url.pathname),
    async (route) => {
      await held.promise;
      await route.fallback();
    },
  );
  return () => {
    held.resolve(undefined);
  };
}

/**
 * Records the ticket ID of every card the page animates from a script. Answers undefined if the
 * recorder never got installed, so "no animation" can't pass by mistake.
 */
async function recordAnimations(page: Page): Promise<() => Promise<unknown>> {
  // An init script may run before the document has its root element, so it touches only
  // `window` and the prototype.
  await page.addInitScript(() => {
    const animated: (string | undefined)[] = [];
    Object.assign(window, { animatedTickets: animated });
    // Called below with the element as `this`.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      animated.push(this.querySelector<HTMLElement>('[data-ticket-id]')?.dataset['ticketId']);
      return animate.apply(this, args);
    };
  });
  return () => page.evaluate((): unknown => Reflect.get(window, 'animatedTickets'));
}

test('asks no other server for anything, fonts included', async ({ page, baseURL }) => {
  const elsewhere: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http') && url.origin !== new URL(baseURL ?? '').origin) {
      elsewhere.push(url.href);
    }
  });
  await aFakeApi(page, { signedIn: true, projects: [project] });
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(elsewhere).toEqual([]);
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`a card changing column, with motion preference ${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const animatedTickets = await recordAnimations(page);
    const ticket = aFakeTicket(project, 'in_progress', { title: 'Add a health endpoint' });
    const api = await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [ticket],
      events: [aFakeEvent(ticket, 'ticket.created')],
    });
    await page.goto(`/projects/${project.id}`);
    const card = page.getByRole('link', { name: ticket.title });
    await card.focus();

    api.state.tickets = [
      aFakeTicket(project, 'in_qa', { id: ticket.id, key: ticket.key, title: ticket.title }),
    ];
    api.state.events.push(aFakeEvent(ticket, 'ticket.submitted_for_qa'));

    await expect(page.getByRole('region', { name: /^In QA 1 ticket$/ })).toContainText(
      ticket.title,
    );
    // The focus moves with the card, whether or not it glides.
    await expect(card).toBeFocused();
    if (reducedMotion === 'reduce') {
      expect(await animatedTickets()).toEqual([]);
    } else {
      await expect.poll(animatedTickets).toContain(ticket.id);
    }
  });
}

test('shows a skeleton while the board loads', async ({ page }) => {
  await aFakeApi(page, {
    signedIn: true,
    projects: [project],
    tickets: [aFakeTicket(project, 'ready', { title: 'Log each request' })],
  });
  const release = await holdBack(page, /\/tickets$/);
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByText('Loading tickets…')).toBeAttached();
  await expect(page.locator('.skeleton-card').first()).toBeVisible();

  release();
  await expect(page.getByRole('link', { name: 'Log each request' })).toBeVisible();
  await expect(page.locator('.skeleton-card')).toHaveCount(0);
});

test('holds a pending button, then confirms', async ({ page }) => {
  await aFakeApi(page, {
    signedIn: true,
    pairings: [aFakePairing({ name: 'build-box', code: 'KDPW7QXM' })],
  });
  const release = await holdBack(page, /\/approve$/);
  await page.goto('/agents');
  await page.getByRole('button', { name: 'Approve build-box' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve runner' });
  await dialog.getByLabel('Code from the runner’s log').fill('KDPW7QXM');
  await dialog.getByRole('button', { name: 'Approve runner' }).click();
  await expect(dialog.getByRole('button', { name: 'Approving…' })).toBeDisabled();
  await expect(dialog.locator('.review-spinner')).toBeVisible();
  await expect(page.locator('.agents-confirmed')).toHaveCount(0);

  release();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.agents-confirmed')).toContainText('build-box');
});

test('sums up a brief once all its tickets are done', async ({ page }) => {
  const done = aFakeTicket(project, 'done', {
    title: 'Add the endpoint',
    done_at: '2027-01-15T11:05:00.000Z',
  });
  const api = await aFakeApi(page, { signedIn: true, projects: [project], tickets: [done] });
  const brief = aFakeBrief(project.id, {
    status: 'approved',
    proposal_id: 'proposal-1',
    decided_by: 'user-example-1',
    decided_at: '2027-01-15T09:00:00.000Z',
    ticket_ids: [done.id],
    tickets: [{ id: done.id, key: done.key }],
  });
  api.plans.briefs.push(brief);
  const summary = 'The ticket is done (1 backend), 2 h 5 min after approval.';

  await page.goto(`/projects/${project.id}`);
  await expect(page.getByRole('region', { name: 'Briefs' })).toContainText(summary);
  await page.goto(`/projects/${project.id}/briefs/${brief.id}`);
  await expect(page.getByText(summary)).toBeVisible();
});
