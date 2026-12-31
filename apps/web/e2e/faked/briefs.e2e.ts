import type { Page } from '@playwright/test';
import { aFakeApi, aFakeProject, type FakeApi } from '../support/fake-api.ts';
import { aFakeBrief, type FakeProposal } from '../support/fake-plans.ts';
import { expect, test } from '../support/test.ts';

const project = aFakeProject({ name: 'Greeting service', repository_status: 'ready' });

/** A plan whose words an attacker would like to see run. */
function aProposal(id: string, number: number): FakeProposal {
  return {
    id,
    number,
    run_id: '0193c000-0000-7000-8000-00000000a001',
    proposed_at: '2027-01-15T08:30:00.000Z',
    tickets: [
      {
        key: 'api',
        title: 'Add the greeting endpoint',
        description: 'GET /greeting answers "Hello, <name>".',
        lane: 'backend',
        blocked_by: [],
      },
      {
        key: 'page',
        title: '<img src=x onerror="window.pwned = true">',
        description: '<script>window.pwned = true</script>',
        lane: 'frontend',
        blocked_by: ['api'],
      },
    ],
  };
}

/** A brief waiting for a decision on proposal 1. */
async function aProposedBrief(page: Page, decisionDelayMs = 0) {
  const api = await aFakeApi(page, { signedIn: true, projects: [project], decisionDelayMs });
  const brief = aFakeBrief(project.id, {
    status: 'proposed',
    latest_proposal_id: 'proposal-1',
  });
  api.plans.briefs.push(brief);
  api.plans.proposals.set(brief.id, aProposal('proposal-1', 1));
  await page.goto(`/projects/${project.id}/briefs/${brief.id}`);
  await expect(page.getByRole('heading', { name: 'Plan 1' })).toBeVisible();
  return { api, brief };
}

const decisionsOf = (api: FakeApi) =>
  api.plans.sent.filter((sent) => /\/(approve|reject)$/.test(sent.path));

test.describe('briefs and their plans', () => {
  test('submits a brief from the project page and opens it while the planner starts', async ({
    page,
  }) => {
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(`/projects/${project.id}`);
    const briefs = page.getByRole('region', { name: 'Briefs' });
    await expect(briefs.getByText('No briefs yet.')).toBeVisible();

    await briefs.getByRole('button', { name: 'New brief' }).click();
    const dialog = page.getByRole('dialog', { name: 'New brief' });
    await dialog.getByRole('button', { name: 'Submit brief' }).click();
    await expect(dialog.getByText('Give the brief a title.')).toBeVisible();
    expect(api.plans.sent).toEqual([]);

    await dialog.getByLabel('Title').fill('Greet people by name');
    await dialog.getByLabel('What should be built?').fill('Add a greeting to the home page.');
    await dialog.getByRole('button', { name: 'Submit brief' }).click();

    await expect(
      page.getByRole('heading', { name: 'Greet people by name', exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Waiting for the planner to start.')).toBeVisible();
    expect(api.plans.sent).toEqual([
      expect.objectContaining({
        body: { title: 'Greet people by name', text: 'Add a greeting to the home page.' },
        idempotencyKey: expect.stringMatching(/.+/),
      }),
    ]);

    // The project page lists it, as the way back to its plan.
    await page.getByRole('link', { name: 'Back to the board' }).click();
    await page.getByRole('link', { name: 'Greet people by name' }).click();
    await expect(page.getByText('Planning', { exact: true })).toBeVisible();
  });

  test('shows the plan by lane, with what each ticket waits for, and agent text only as text', async ({
    page,
  }) => {
    await aProposedBrief(page);

    const backend = page.getByRole('region', { name: 'backend lane' });
    const frontend = page.getByRole('region', { name: 'frontend lane' });
    await expect(backend.getByText('Add the greeting endpoint')).toBeVisible();
    await expect(frontend.getByText('<img src=x onerror="window.pwned = true">')).toBeVisible();
    await expect(frontend.getByText('<script>window.pwned = true</script>')).toBeVisible();
    await expect(frontend.getByText('Waits for: Add the greeting endpoint')).toBeVisible();
    await expect(page.locator('.plan-lanes img, .plan-lanes script')).toHaveCount(0);
    expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
  });

  test('approves exactly the plan shown: pending at once, approved only once the server answers', async ({
    page,
  }) => {
    const { api } = await aProposedBrief(page, 1_000);

    await page.getByRole('button', { name: 'Approve plan' }).click();
    await expect(page.getByRole('button', { name: 'Approving…' })).toBeDisabled();
    await expect(page.getByRole('status').getByText('Sending your decision…')).toBeVisible();
    await expect(page.locator('.review-confirmed')).toHaveText('✓Approved');
    await expect(page.getByRole('link', { name: 'See the tickets on the board' })).toBeVisible();
    // Each ticket of the plan now links to the one made from it, by its key.
    const made = page.getByRole('region', { name: 'frontend lane' });
    await expect(made.getByRole('link', { name: 'DEMO-101', exact: true })).toHaveAttribute(
      'href',
      `/projects/${project.id}/tickets/ticket-made-2`,
    );
    expect(decisionsOf(api).map((sent) => sent.body)).toEqual([{ proposal_id: 'proposal-1' }]);
  });

  test('refuses a plan the planner replaced, reads the new one, and decides nothing by itself', async ({
    page,
  }) => {
    const { api, brief } = await aProposedBrief(page);
    // The planner proposes again while the person reads plan 1.
    api.plans.proposals.set(brief.id, aProposal('proposal-2', 2));

    await page.getByRole('button', { name: 'Approve plan' }).click();

    await expect(page.getByRole('alert')).toHaveText(
      'The planner proposed a new plan since you looked. Read the new plan before deciding.',
    );
    await expect(page.getByRole('heading', { name: 'Plan 2' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve plan' })).toBeEnabled();
    expect(decisionsOf(api).map((sent) => sent.body)).toEqual([{ proposal_id: 'proposal-1' }]);
  });

  test('rejects with a reason, and only once the reason is given', async ({ page }) => {
    const { api } = await aProposedBrief(page);

    await page.getByRole('button', { name: 'Reject plan' }).click();
    await page.getByRole('button', { name: 'Send rejection' }).click();
    await expect(page.getByText('Say why, so the next brief can do better.')).toBeVisible();
    expect(decisionsOf(api)).toEqual([]);

    await page.getByLabel('Why are you rejecting it?').fill('Split the page from the endpoint.');
    await page.getByRole('button', { name: 'Send rejection' }).click();

    await expect(
      page.getByText('Rejected because: Split the page from the endpoint.'),
    ).toBeVisible();
    await expect(page.getByText(/^Submitted by you ·/)).toBeVisible();
    await expect(page.getByText(/^Rejected by you ·/)).toBeVisible();
    expect(decisionsOf(api).map((sent) => sent.body)).toEqual([
      { proposal_id: 'proposal-1', reason: 'Split the page from the endpoint.' },
    ]);
  });
});
