import type { Page } from '@playwright/test';
import { aFakeApi, aFakeMember, aFakeRunner, exampleOrganizations } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

const { example, demo } = exampleOrganizations;
const row = (page: Page, name: string) => page.getByRole('row', { name: new RegExp(name) });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const ben = aFakeMember({ display_name: 'Ben Example' });

test.describe('the members page for an admin', () => {
  test('lists names, roles and when each joined', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, otherMembers: [ben] });
    await page.goto('/board');
    await page.getByRole('link', { name: 'Members' }).click();
    await expect(page).toHaveURL('/members');
    await expect(row(page, 'Ada Example')).toContainText('(you)');
    await expect(row(page, 'Ada Example')).toContainText('Admin');
    await expect(row(page, 'Ben Example')).toContainText('Member');
    await expect(row(page, 'Ben Example').locator('time')).toHaveAttribute(
      'datetime',
      ben.joined_at,
    );
  });

  test('gives a member another role', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, otherMembers: [ben] });
    await page.goto('/members');
    await button(page, 'Make admin… Ben Example').click();
    const dialog = page.getByRole('dialog', { name: 'Make admin' });
    await expect(dialog).toContainText('Ben Example will be able to approve and revoke runners');
    await dialog.getByRole('button', { name: 'Make admin' }).click();

    await expect(dialog).toBeHidden();
    await expect(page.getByRole('status')).toHaveText('Ben Example is now an admin.');
    await expect(row(page, 'Ben Example')).toContainText('Admin');
    const [change] = api.requests.filter((request) => request.method === 'PUT');
    expect(change?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('removes a member after naming the runners they approved, which stay', async ({ page }) => {
    await aFakeApi(page, {
      signedIn: true,
      otherMembers: [ben],
      runners: [
        aFakeRunner({ name: 'laptop' }),
        aFakeRunner({ name: 'build-box', approved_by: ben.id }),
      ],
    });
    await page.goto('/members');
    await button(page, 'Remove… Ben Example').click();
    const dialog = page.getByRole('dialog', { name: 'Remove member' });
    await expect(dialog).toContainText('Ben Example (Member, joined');
    await expect(dialog.getByRole('listitem')).toHaveText(['build-box']);
    await expect(dialog).toContainText('stay paired and keep working');
    await expect(dialog.getByRole('link', { name: 'Agents and runs' })).toHaveAttribute(
      'href',
      '/agents',
    );

    await dialog.getByRole('button', { name: 'Remove member' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('status')).toHaveText('Removed Ben Example.');
    await expect(row(page, 'Ben Example')).toHaveCount(0);
  });

  test('says why the last admin can neither step down nor leave', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, otherMembers: [ben] });
    await page.goto('/members');
    await button(page, 'Make member… Ada Example').click();
    const stepDown = page.getByRole('dialog', { name: 'Make member' });
    await stepDown.getByRole('button', { name: 'Make member' }).click();
    await expect(stepDown.getByRole('alert')).toContainText('Make someone else an admin first');
    await stepDown.getByRole('button', { name: 'Cancel' }).click();

    await button(page, 'Leave…').click();
    const leave = page.getByRole('dialog', { name: 'Leave Example Org' });
    await leave.getByRole('button', { name: 'Leave organization' }).click();
    await expect(leave.getByRole('alert')).toContainText('at least one admin');
  });

  test('offers no more managing once the admin has stepped down', async ({ page }) => {
    const cy = aFakeMember({ display_name: 'Cy Example', role: 'admin' });
    await aFakeApi(page, { signedIn: true, otherMembers: [cy] });
    await page.goto('/members');
    await button(page, 'Make member… Ada Example').click();
    const dialog = page.getByRole('dialog', { name: 'Make member' });
    await dialog.getByRole('button', { name: 'Make member' }).click();
    await expect(page.getByRole('status')).toHaveText('You are now a member.');
    await expect(button(page, 'Remove… Cy Example')).toHaveCount(0);
    await expect(button(page, 'Leave…')).toBeVisible();
  });
});

test.describe('the members page for a member', () => {
  const asMember = { ...example, role: 'member' } as const;
  const admin = aFakeMember({ display_name: 'Cy Example', role: 'admin' });

  test('offers leaving and nothing else, then says they are in no organization', async ({
    page,
  }) => {
    await aFakeApi(page, {
      ...{ signedIn: true, organizations: [asMember], otherMembers: [admin] },
    });
    await page.goto('/members');
    await expect(row(page, 'Cy Example')).toBeVisible();
    await expect(page.getByRole('button', { name: /Make |Remove/ })).toHaveCount(0);

    await button(page, 'Leave…').click();
    await page
      .getByRole('dialog', { name: 'Leave Example Org' })
      .getByRole('button', { name: 'Leave organization' })
      .click();
    await expect(
      page.getByRole('heading', { name: 'You’re not in an organization' }),
    ).toBeVisible();
  });

  test('shows the organizations that are left after leaving one', async ({ page }) => {
    await aFakeApi(page, {
      ...{ signedIn: true, organizations: [asMember, demo], otherMembers: [admin] },
    });
    await page.goto('/choose-organization');
    await page.getByRole('button', { name: /Example Org/ }).click();
    await expect(page).toHaveURL('/board');
    await page.goto('/members');
    await button(page, 'Leave…').click();
    await page
      .getByRole('dialog', { name: 'Leave Example Org' })
      .getByRole('button', { name: 'Leave organization' })
      .click();
    await expect(page.getByRole('heading', { name: 'Choose an organization' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Demo Labs/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Example Org/ })).toHaveCount(0);
  });

  test('someone removed meanwhile lands on the page that says so', async ({ page }) => {
    const api = await aFakeApi(page, {
      ...{ signedIn: true, organizations: [asMember], otherMembers: [admin] },
    });
    await page.goto('/members');
    await expect(row(page, 'Cy Example')).toBeVisible();
    api.state.organizations = [];
    // The next request is refused, whichever page makes it.
    await page.getByRole('link', { name: 'Agents and runs' }).click();
    await expect(
      page.getByRole('heading', { name: 'You’re not in an organization' }),
    ).toBeVisible();
  });
});
