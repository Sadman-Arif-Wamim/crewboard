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
    // Each page's heading takes focus once it is shown; Tab and Shift+Tab continue from it.
    await expect(page.getByRole('heading', { name: 'Board', exact: true })).toBeFocused();
    await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();

    // The sidebar comes before the page heading, so the way to it is backwards.
    await tabTo(page, 'Agents and runs', { backwards: true });
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/agents');
    await expect(page.getByRole('heading', { name: 'Agents and runs' })).toBeFocused();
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

  test('creates a project', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('heading', { name: 'Board', exact: true })).toBeFocused();
    await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();

    await tabTo(page, 'Create project');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Create project' });
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await expectVisibleFocus(page);
    await page.keyboard.type('Checkout service');
    await page.keyboard.press('Tab');
    await expect(dialog.getByLabel('Key')).toBeFocused();
    await expect(dialog.getByLabel('Key')).toHaveValue('CS');

    // The radio group is one Tab stop; the arrow keys move between starting points.
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('radio', { name: /^Empty repository/ })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(dialog.getByRole('radio', { name: /^Node\.js starter/ })).toBeChecked();
    await expectVisibleFocus(page);

    await tabTo(page, 'Create project');
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    expect(api.projectCreations.map((creation) => creation.body)).toEqual([
      { name: 'Checkout service', key: 'CS', seed: 'node-starter' },
    ]);
    await expect(page.getByRole('heading', { name: 'Setting up the repository' })).toBeVisible();
  });

  test('closes the create-project dialog with Escape, back where it started', async ({ page }) => {
    await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    // Waits for the settled page: its heading takes focus only once it is shown.
    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('heading', { name: 'Board', exact: true })).toBeFocused();
    await tabTo(page, 'New project', { backwards: true });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Create project' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByRole('button', { name: 'New project' })).toBeFocused();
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
