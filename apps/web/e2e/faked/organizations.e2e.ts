import { aFakeApi, exampleOrganizations } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const { example, demo } = exampleOrganizations;

test.describe('organizations', () => {
  test('asks someone in several organizations to choose, then remembers it', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });

    await page.goto('/board');
    await expect(page).toHaveURL('/choose-organization?redirect=%2Fboard');
    await expect(page.getByText('Signed in as Ada Example.')).toBeVisible();
    await page.getByRole('button', { name: /Demo Labs/ }).click();

    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('link', { name: 'Demo Labs, switch organization' })).toBeVisible();
    await expect(page.getByRole('complementary')).toContainText('Member');

    await page.reload();
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Demo Labs');
  });

  test('switches organization from the sidebar', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });
    await page.goto('/board');
    await page.getByRole('button', { name: /Example Org/ }).click();
    await expect(page).toHaveURL('/board');

    await page.getByRole('link', { name: 'Example Org, switch organization' }).click();
    await expect(page.getByRole('heading', { name: 'Choose an organization' })).toBeVisible();
    await page.getByRole('button', { name: /Demo Labs/ }).click();
    await expect(page.getByRole('link', { name: 'Demo Labs, switch organization' })).toBeVisible();
  });

  test('goes straight to the board for someone in one organization', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example] });
    await page.goto('/');
    await expect(page).toHaveURL('/board');
    await expect(
      page.getByRole('link', { name: 'Example Org, switch organization' }),
    ).toBeVisible();
  });
});

test.describe('signing out', () => {
  test('ends the session for the chosen organization and returns to sign-in', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, organizations: [example] });
    await page.goto('/board');
    await page.getByRole('button', { name: 'Sign out' }).click();

    await expect(page).toHaveURL('/sign-in');
    const signOut = api.requests.find((request) => request.path === '/v1/auth/sign-out');
    expect(signOut?.headers['crewboard-org-id']).toBe(example.id);
    expect(signOut?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);

    await page.goto('/board');
    await expect(page).toHaveURL('/sign-in?redirect=%2Fboard');
  });

  test('can sign out from the organization chooser', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });
    await page.goto('/choose-organization');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL('/sign-in');
  });
});
