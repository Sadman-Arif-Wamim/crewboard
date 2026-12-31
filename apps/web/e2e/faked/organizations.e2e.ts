import { aFakeApi, exampleOrganizations } from '../support/fake-api.ts';
import { expect, organizationSwitcher, test } from '../support/test.ts';

const { example, demo } = exampleOrganizations;

test.describe('organizations', () => {
  test('asks someone in several organizations to choose, then remembers it', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });

    await page.goto('/board');
    await expect(page).toHaveURL('/choose-organization?redirect=%2Fboard');
    await expect(page.getByText('Signed in as Ada Example.')).toBeVisible();
    await page.getByRole('button', { name: /Demo Labs/ }).click();

    await expect(page).toHaveURL('/board');
    await expect(organizationSwitcher(page, 'Demo Labs')).toBeVisible();
    // Exact: the sidebar also links to the page of the Members.
    await expect(
      page.getByRole('complementary').getByText('Member', { exact: true }),
    ).toBeVisible();

    await page.reload();
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Demo Labs');
  });

  test('switches organization from the sidebar', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });
    await page.goto('/board');
    await page.getByRole('button', { name: /Example Org/ }).click();
    await expect(page).toHaveURL('/board');

    await organizationSwitcher(page, 'Example Org').click();
    await expect(page.getByRole('heading', { name: 'Choose an organization' })).toBeVisible();
    await page.getByRole('button', { name: /Demo Labs/ }).click();
    await expect(organizationSwitcher(page, 'Demo Labs')).toBeVisible();
  });

  test('goes straight to the board for someone in one organization', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example] });
    await page.goto('/');
    await expect(page).toHaveURL('/board');
    await expect(organizationSwitcher(page, 'Example Org')).toBeVisible();
  });
});

test.describe('signing out', () => {
  test('ends the session, naming no organization, and returns to sign-in', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, organizations: [example] });
    await page.goto('/board');
    await page.getByRole('button', { name: 'Sign out' }).click();

    await expect(page).toHaveURL('/sign-in');
    const signOut = api.requests.find((request) => request.path === '/v1/auth/sign-out');
    expect(signOut?.headers).not.toHaveProperty('crewboard-org-id');

    await page.goto('/board');
    await expect(page).toHaveURL('/sign-in?redirect=%2Fboard');
  });

  test('can sign out from the organization chooser', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });
    await page.goto('/choose-organization');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL('/sign-in');
  });

  test('someone in no organization is told so, and can sign out', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, organizations: [] });
    await page.goto('/board');
    await expect(
      page.getByRole('heading', { name: 'You’re not in an organization' }),
    ).toBeVisible();
    await expect(page.getByText('Signed in as Ada Example.')).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL('/sign-in');
  });
});
