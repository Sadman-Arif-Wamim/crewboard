import type { Page } from '@playwright/test';
import {
  aFakeApi,
  aFakeEvent,
  aFakeProject,
  aFakeTicket,
  type FakeApi,
  type FakeTicket,
  type RecordedRequest,
} from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
const listPath = `/v1/orgs/org-example-1/projects/${project.id}/tickets`;
const feedPath = '/v1/orgs/org-example-1/events/stream';

function column(page: Page, name: string) {
  return page.getByRole('region', { name: new RegExp(`^${name} \\d+ tickets?$`) });
}

function feedRequests(api: FakeApi): readonly RecordedRequest[] {
  return api.requests.filter((request) => request.path === feedPath);
}

/**
 * Where a feed request asks to resume: its Last-Event-ID, else its `after` parameter, as the
 * server reads them (ADR 0023), or null when it names neither.
 */
function resumePosition(request: RecordedRequest): string | null {
  return request.headers['last-event-id'] ?? new URLSearchParams(request.search).get('after');
}

function listReads(api: FakeApi): number {
  return api.requests.filter((request) => request.method === 'GET' && request.path === listPath)
    .length;
}

/** Puts the ticket in another state on the fake server, as an agent's transition would. */
function move(
  api: FakeApi,
  ticket: FakeTicket,
  status: Parameters<typeof aFakeTicket>[1],
): FakeTicket {
  const moved = aFakeTicket(project, status, {
    ...{ id: ticket.id, key: ticket.key, title: ticket.title },
  });
  api.state.tickets = api.state.tickets.map((candidate) =>
    candidate.id === ticket.id ? moved : candidate,
  );
  return moved;
}

test.describe('the live board', () => {
  test('moves a card when the feed says its ticket changed, and announces where', async ({
    page,
  }) => {
    const ticket = aFakeTicket(project, 'in_progress', { title: 'Add a health endpoint' });
    const created = aFakeEvent(ticket, 'ticket.created');
    const api = await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [ticket],
      events: [created],
    });
    await page.goto(`/projects/${project.id}`);
    await expect(column(page, 'In progress')).toContainText('Add a health endpoint');

    // The feed opens after the seq the board was read at.
    await expect.poll(() => feedRequests(api)[0]?.search).toBe(`?after=${String(created.seq)}`);

    // Status events are not in the catalogue yet; the board reads any event naming a ticket.
    move(api, ticket, 'in_qa');
    const submitted = aFakeEvent(ticket, 'ticket.submitted_for_qa');
    api.state.events.push(submitted);

    await expect(column(page, 'In QA')).toContainText('Add a health endpoint');
    await expect(column(page, 'In progress')).toContainText('No tickets');
    await expect(page.locator('p[aria-live="polite"]')).toHaveText(
      `${ticket.key} “Add a health endpoint” moved to In QA.`,
    );

    // Each stream the fake ends is resumed after the last event it delivered. ADR 0023 allows
    // Last-Event-ID or ?after=, so the test reads either; a failure prints every position.
    await expect.poll(() => feedRequests(api).map(resumePosition)).toContain(String(submitted.seq));
    expect(listReads(api)).toBe(1);
  });

  test('after a long gap, reads the board again instead of resuming', async ({ page }) => {
    const startedAt = new Date('2027-01-15T09:00:00.000Z');
    await page.clock.setFixedTime(startedAt);
    const ticket = aFakeTicket(project, 'in_review', { title: 'Log each request' });
    const api = await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [ticket],
      events: [aFakeEvent(ticket, 'ticket.created')],
    });
    await page.goto(`/projects/${project.id}`);
    await expect(column(page, 'In review')).toContainText('Log each request');
    await expect.poll(() => feedRequests(api).length).toBeGreaterThan(0);

    // The next reconnect waits, two minutes pass, and meanwhile the ticket moves.
    const release = api.holdFeed();
    const before = feedRequests(api).length;
    await expect.poll(() => feedRequests(api).length).toBeGreaterThan(before);
    const held = feedRequests(api).length;
    move(api, ticket, 'done');
    api.state.events.push(aFakeEvent(ticket, 'ticket.approved'));
    await page.clock.setFixedTime(new Date(startedAt.getTime() + 2 * 60_000));
    release();

    await expect(column(page, 'Done')).toContainText('Log each request');
    expect(listReads(api)).toBe(2);
    // A new stream, after the board's new seq, instead of the browser's resumed one.
    const latest = Math.max(...api.state.events.map((event) => event.seq));
    await expect
      .poll(() =>
        feedRequests(api)
          .slice(held)
          .map((request) => request.search),
      )
      .toContain(`?after=${String(latest)}`);
    const reopened = feedRequests(api)
      .slice(held)
      .find((request) => request.search === `?after=${String(latest)}`);
    expect(reopened?.headers['last-event-id']).toBeUndefined();
    await expect(page.locator('p[aria-live="polite"]')).toHaveText(
      `${ticket.key} “Log each request” moved to Done.`,
    );
  });

  test('when the session ends, a refused feed leads to sign-in, not to a retry', async ({
    page,
  }) => {
    const ticket = aFakeTicket(project, 'ready', { title: 'Add a health endpoint' });
    const api = await aFakeApi(page, { signedIn: true, projects: [project], tickets: [ticket] });
    await page.goto(`/projects/${project.id}`);
    await expect(column(page, 'Ready')).toContainText('Add a health endpoint');
    await expect.poll(() => feedRequests(api).length).toBeGreaterThan(0);

    api.state.signedIn = false;

    await expect(page).toHaveURL(
      `/sign-in?redirect=${encodeURIComponent(`/projects/${project.id}`)}`,
    );
    await expect(page.getByText('The tickets couldn’t be loaded.')).toHaveCount(0);
    // The feed was refused, the board read once more, got 401, and nothing tried again.
    expect(listReads(api)).toBe(2);
  });
});
