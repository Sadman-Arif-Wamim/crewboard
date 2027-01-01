import { addVirtualAuthenticator } from '../support/authenticator.ts';
import { expect, test } from '../support/test.ts';

// Runs against the real server and its database. Both people and their passkeys are made here, in
// throwaway virtual authenticators.
test('an admin makes a link, and somebody new joins with it from another browser', async ({
  page,
  browser,
}) => {
  const suffix = String(Date.now());
  const [admin, guest] = [`Ada Example ${suffix}`, `Ben Example ${suffix}`];
  const organization = `Example Org ${suffix}`;

  await addVirtualAuthenticator(page);
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Display name').fill(admin);
  await page.getByLabel(/Organization name/).fill(organization);
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await expect(page).toHaveURL('/board');

  await page.getByRole('link', { name: 'Members' }).click();
  await page.getByRole('button', { name: 'Create invite link' }).click();
  const link = await page.getByLabel('New invite link').inputValue();

  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await addVirtualAuthenticator(other);
    await other.goto(link);
    await expect(other.getByText(`${admin} invites you to join ${organization}`)).toBeVisible();
    expect(new URL(other.url()).hash).toBe('');
    await other.getByLabel('Display name').fill(guest);
    await other.getByRole('button', { name: 'Create a passkey and join' }).click();
    await expect(other).toHaveURL(/\/board$/);
    await other.getByRole('link', { name: 'Members' }).click();
    for (const name of [admin, guest]) {
      await expect(other.getByRole('row', { name: new RegExp(name) })).toBeVisible();
    }

    // It worked once.
    const third = await context.newPage();
    await third.goto(link);
    await expect(
      third.getByRole('heading', { name: 'This invite link can’t be used' }),
    ).toBeVisible();
  } finally {
    await context.close();
  }

  await page.reload();
  await expect(page.getByRole('row', { name: new RegExp(guest) })).toContainText('Member');
  await expect(page.getByText('There are no open invites.')).toBeVisible();
});
