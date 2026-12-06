import { addVirtualAuthenticator, savedPasskeyCount } from '../support/authenticator.ts';
import { expect, test } from '../support/test.ts';

// Runs against the real server, its database and its passkey verification. The person and
// their passkey are created here, in a throwaway virtual authenticator.
test('signs up with a passkey, signs out, signs back in and lands on the board', async ({
  page,
}) => {
  const authenticator = await addVirtualAuthenticator(page);
  const displayName = `Example Person ${String(Date.now())}`;

  const response = await page.goto('/board');
  expect(response?.headers()['content-security-policy']).toMatch(/^default-src 'self'/);
  await expect(page).toHaveURL('/sign-in?redirect=%2Fboard');

  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Display name').fill(displayName);
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await expect(page).toHaveURL('/board');
  await expect(page.getByRole('complementary')).toContainText(displayName);
  await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
  expect(await savedPasskeyCount(authenticator)).toBe(1);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL('/sign-in');
  await page.goto('/board');
  await expect(page).toHaveURL('/sign-in?redirect=%2Fboard');

  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page).toHaveURL('/board');
  await expect(page.getByRole('complementary')).toContainText(displayName);
  await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
});
