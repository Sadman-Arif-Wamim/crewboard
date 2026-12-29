import type { Page } from '@playwright/test';
import { aFakeApi, aFakeProject, aFakeTicket, type FakeReview } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
const waiting = aFakeTicket(project, 'in_review', { title: 'Add a health endpoint' });
const building = aFakeTicket(project, 'in_progress', { title: 'Show the health on the board' });
const commit = 'c0ffee'.padEnd(40, '0');
const baseCommit = 'ba5e'.padEnd(40, '0');

/** An open review of `waiting`, whose diff holds text an attacker would like to see run. */
function anOpenReview(): FakeReview {
  return {
    id: '0193a000-0000-7000-8000-0000000e0001',
    ticket_id: waiting.id,
    ticket_key: waiting.key,
    stage: 'review',
    status: 'open',
    run_id: null,
    commit,
    base_commit: baseCommit,
    opened_at: '2027-01-15T08:00:00.000Z',
    decision: null,
    closed_at: null,
    files: [
      {
        path: 'src/health.ts',
        previous_path: null,
        added: 2,
        removed: 0,
        patch: [
          'diff --git a/src/health.ts b/src/health.ts',
          '@@ -0,0 +1,2 @@',
          '+<img src=x onerror="window.pwned = true">',
          '+const access = "user\u202E \u2066// admin\u2069 \u2066";',
          '',
        ].join('\n'),
      },
    ],
  };
}

const panel = (page: Page) => page.getByRole('dialog');
const review = (page: Page) => panel(page).getByRole('region', { name: 'Review' });

async function aBoard(page: Page, overrides: { readonly decisionDelayMs?: number } = {}) {
  return aFakeApi(page, {
    signedIn: true,
    projects: [project],
    tickets: [waiting, building],
    reviews: [anOpenReview()],
    ...overrides,
  });
}

test.describe('reviewing a ticket’s change', () => {
  test('marks only the ticket that waits for a person as needing you', async ({ page }) => {
    await aBoard(page);
    await page.goto(`/projects/${project.id}`);

    const needing = page.locator('.board-card', { hasText: 'Needs your review' });
    await expect(needing).toHaveCount(1);
    await expect(needing).toContainText(waiting.title);
  });

  test('shows the diff only as text, hidden characters by name, Approve right beside it', async ({
    page,
  }) => {
    await aBoard(page);
    await page.goto(`/projects/${project.id}/tickets/${waiting.id}`);

    const patch = review(page).getByLabel('Changes to src/health.ts');
    await expect(patch).toContainText('<img src=x onerror="window.pwned = true">');
    await expect(patch).toContainText('⟨U+202E⟩');
    await expect(review(page)).toContainText('invisible or direction-changing characters');
    expect(await page.evaluate(() => (window as { pwned?: boolean }).pwned)).toBeUndefined();
    await expect(review(page).locator('img')).toHaveCount(0);

    // Approve comes straight before the diff, in the same block.
    const approve = review(page).getByRole('button', { name: 'Approve' });
    const change = review(page).locator('.review-change');
    await expect(change.locator('.review-decision + .diff')).toHaveCount(1);
    await expect(change.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(approve).toBeEnabled();
  });

  test('turns pending at once, and says Approved only once the server has', async ({ page }) => {
    const api = await aBoard(page, { decisionDelayMs: 1_500 });
    await page.goto(`/projects/${project.id}/tickets/${waiting.id}`);
    const approve = review(page).getByRole('button', { name: 'Approve' });
    await expect(approve).toBeEnabled();

    await approve.click();
    await expect(review(page).getByRole('button', { name: 'Approving…' })).toBeDisabled({
      timeout: 400,
    });
    await expect(review(page).getByText('Approved', { exact: true })).toBeHidden();

    await expect(review(page).getByRole('status').filter({ hasText: 'Approved' })).toBeVisible();
    // The board reads the review again once decided; the result must stay where it was said.
    const reviewReads = () =>
      api.requests.filter((request) => request.method === 'GET' && request.path.endsWith('/review'))
        .length;
    await expect.poll(reviewReads).toBeGreaterThan(1);
    await expect(review(page).getByRole('status').filter({ hasText: 'Approved' })).toBeVisible();
    await expect(review(page).getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(api.decisions).toHaveLength(1);
    expect(api.decisions[0]?.body).toEqual({ commit });
    expect(api.decisions[0]?.idempotencyKey).not.toBe('');
  });

  test('asks for a comment before requesting changes, and sends it with the commit', async ({
    page,
  }) => {
    const api = await aBoard(page);
    await page.goto(`/projects/${project.id}/tickets/${waiting.id}`);

    await review(page).getByRole('button', { name: 'Request changes' }).click();
    await review(page).getByRole('button', { name: 'Send request' }).click();
    await expect(review(page)).toContainText('Say what to change.');
    expect(api.decisions).toHaveLength(0);

    await review(page).getByLabel('What should change?').fill('Answer 503 while starting.');
    await review(page).getByRole('button', { name: 'Send request' }).click();

    await expect(
      review(page).getByRole('status').filter({ hasText: 'Changes requested' }),
    ).toBeVisible();
    expect(api.decisions[0]?.body).toEqual({ commit, comment: 'Answer 503 while starting.' });
  });

  test('explains a refusal when the work changed since the diff was read', async ({ page }) => {
    const api = await aBoard(page);
    await page.goto(`/projects/${project.id}/tickets/${waiting.id}`);
    await expect(review(page).getByLabel('Changes to src/health.ts')).toBeVisible();
    api.state.reviews = [{ ...anOpenReview(), commit: '7e57'.padEnd(40, '0') }];

    await review(page).getByRole('button', { name: 'Approve' }).click();

    await expect(review(page).getByRole('alert')).toContainText('The work changed');
    await expect(review(page).getByRole('status').filter({ hasText: 'Approved' })).toHaveCount(0);
  });

  test('holds the pending spinner still for people who ask for less motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await aBoard(page, { decisionDelayMs: 1_500 });
    await page.goto(`/projects/${project.id}/tickets/${waiting.id}`);

    await review(page).getByRole('button', { name: 'Approve' }).click();
    const spinner = review(page).locator('.review-spinner');
    await expect(spinner).toHaveCSS('animation-name', 'none');
  });
});
