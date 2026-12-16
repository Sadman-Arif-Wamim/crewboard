import { addSavedPasskey, addVirtualAuthenticator } from '../support/authenticator.ts';
import { aFakeApi } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

test.describe('signing in', () => {
  test('serves the page with the production Content-Security-Policy', async ({ page }) => {
    await aFakeApi(page);
    const response = await page.goto('/sign-in');
    const headers = response?.headers() ?? {};
    expect(headers['content-security-policy']).toBe(
      "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    await expect(page.getByRole('heading', { name: 'Sign in to crewboard' })).toBeVisible();
  });

  test('sends a visitor to the sign-in page, then back where they were going', async ({ page }) => {
    const api = await aFakeApi(page);
    const authenticator = await addVirtualAuthenticator(page);
    api.state.knownCredentials.add(await addSavedPasskey(authenticator));

    await page.goto('/agents');
    await expect(page).toHaveURL('/sign-in?redirect=%2Fagents');
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();

    await expect(page).toHaveURL('/agents');
    await expect(page.getByText('No runners are paired yet.')).toBeVisible();
  });

  test('shows the board with the person’s name and no projects after signing in', async ({
    page,
  }) => {
    const api = await aFakeApi(page);
    const authenticator = await addVirtualAuthenticator(page);
    api.state.knownCredentials.add(await addSavedPasskey(authenticator));

    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();

    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('complementary')).toContainText('Ada Example');
    await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
  });

  test('explains a passkey the server does not accept', async ({ page }) => {
    await aFakeApi(page);
    const authenticator = await addVirtualAuthenticator(page);
    await addSavedPasskey(authenticator);

    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();

    await expect(page.getByRole('alert')).toHaveText(
      'That passkey didn’t work. Try again, or create an account.',
    );
    await expect(page).toHaveURL('/sign-in');
  });

  test('takes a signed-in person past the sign-in page', async ({ page }) => {
    await aFakeApi(page, { signedIn: true });
    await page.goto('/sign-in');
    await expect(page).toHaveURL('/board');
  });

  test('drops a redirect that would leave the site', async ({ page }) => {
    const api = await aFakeApi(page);
    const authenticator = await addVirtualAuthenticator(page);
    api.state.knownCredentials.add(await addSavedPasskey(authenticator));

    await page.goto('/sign-in?redirect=%2F%2Fother.example%2F');
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await expect(page).toHaveURL('/board');
  });
});

test.describe('creating an account', () => {
  test('creates a passkey and the first organization, then shows the board', async ({ page }) => {
    const api = await aFakeApi(page);
    await addVirtualAuthenticator(page);

    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await expect(page.getByRole('heading', { name: 'Create your account' })).toBeFocused();
    await page.getByLabel('Display name').fill('Example Person');
    await page.getByLabel(/Organization name/).fill('Example Team');
    await page.getByRole('button', { name: 'Create a passkey' }).click();

    await expect(page).toHaveURL('/board');
    await expect(page.getByRole('complementary')).toContainText('Example Person');
    await expect(page.getByRole('complementary')).toContainText('Example Team');
    await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
    expect(api.lastSignUp?.['organization_name']).toBe('Example Team');
  });

  test('leaves the organization name out when it is empty', async ({ page }) => {
    const api = await aFakeApi(page);
    await addVirtualAuthenticator(page);

    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Display name').fill('Example Person');
    await page.getByRole('button', { name: 'Create a passkey' }).click();

    await expect(page).toHaveURL('/board');
    expect(api.lastSignUp).toBeDefined();
    expect(api.lastSignUp).not.toHaveProperty('organization_name');
  });

  test('points to signing in when the passkey is already registered', async ({ page }) => {
    await aFakeApi(page, { passkeyAlreadyRegistered: true });
    await addVirtualAuthenticator(page);

    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Display name').fill('Example Person');
    await page.getByRole('button', { name: 'Create a passkey' }).click();

    await expect(page.getByRole('alert')).toHaveText(
      'This passkey already belongs to an account. Sign in with it instead.',
    );
  });
});
