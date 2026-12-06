import { addSavedPasskey, addVirtualAuthenticator } from '../support/authenticator.ts';
import { aFakeApi, exampleOrganizations } from '../support/fake-api.ts';
import { expect, expectVisibleFocus, organizationSwitcher, tabTo, test } from '../support/test.ts';

test.describe('with the keyboard alone', () => {
  test('signs in, moves between pages, switches theme and signs out', async ({ page }) => {
    const api = await aFakeApi(page);
    const authenticator = await addVirtualAuthenticator(page);
    api.state.knownCredentials.add(await addSavedPasskey(authenticator));

    await page.goto('/sign-in');
    // Each step's heading takes focus once the page is ready; Tab continues from it.
    await expect(page.getByRole('heading', { name: 'Sign in to crewboard' })).toBeFocused();
    await tabTo(page, 'Sign in with a passkey');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();

    await tabTo(page, 'Agents and runs');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/agents');
    await expect(page.getByRole('heading', { name: 'No agents connected yet' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Agents and runs' })).toHaveAttribute(
      'aria-current',
      'page',
    );

    await tabTo(page, 'Switch to dark theme');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveClass(/dark/);

    // The sidebar comes before the top bar, so the way back to it is backwards.
    await tabTo(page, 'Sign out', { backwards: true });
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/sign-in');
  });

  test('creates an account', async ({ page }) => {
    await aFakeApi(page);
    await addVirtualAuthenticator(page);

    await page.goto('/sign-in');
    await expect(page.getByRole('heading', { name: 'Sign in to crewboard' })).toBeFocused();
    await tabTo(page, 'Create an account');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Create your account' })).toBeFocused();

    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Display name')).toBeFocused();
    await expectVisibleFocus(page);
    await page.keyboard.type('Example Person');
    await page.keyboard.press('Enter');

    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('complementary')).toContainText('Example Person');
  });

  test('chooses an organization', async ({ page }) => {
    const { example, demo } = exampleOrganizations;
    await aFakeApi(page, { signedIn: true, organizations: [example, demo] });

    await page.goto('/board');
    await expect(page.getByRole('heading', { name: 'Choose an organization' })).toBeFocused();
    await tabTo(page, /Demo Labs/);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/board');
    await expect(organizationSwitcher(page, 'Demo Labs')).toBeVisible();
  });
});
