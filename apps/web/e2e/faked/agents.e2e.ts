import { aFakeApi, aFakePairing, aFakeRunner } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

test.describe('agents page', () => {
  test('lists a waiting request by name and time left, never its code', async ({ page }) => {
    await aFakeApi(page, {
      signedIn: true,
      pairings: [aFakePairing({ name: 'build-box', code: 'KDPW7QXM' })],
    });
    await page.goto('/agents');
    // The approve dialog repeats the warning; it is in the page but closed, so look in the section.
    const waiting = page.getByRole('region', { name: 'Waiting for approval' });
    const request = waiting.getByRole('listitem').filter({ hasText: 'build-box' });
    await expect(request).toContainText('9 min left');
    await expect(waiting.getByText(/Approve only a runner you started yourself/)).toBeVisible();
    await expect(page.locator('body')).not.toContainText('KDPW');
    await expect(page.getByText('org-example-1')).toBeVisible();
  });

  test('approves a runner by the code typed from its log', async ({ page }) => {
    const api = await aFakeApi(page, {
      signedIn: true,
      pairings: [aFakePairing({ name: 'build-box', code: 'KDPW7QXM' })],
    });
    await page.goto('/agents');
    await page.getByRole('button', { name: 'Approve build-box' }).click();
    const dialog = page.getByRole('dialog', { name: 'Approve runner' });
    await expect(dialog).toContainText('build-box');
    await expect(dialog.getByLabel('Code from the runner’s log')).toHaveValue('');

    // A code of the wrong shape is caught before sending.
    await dialog.getByLabel('Code from the runner’s log').fill('KDPW');
    await dialog.getByRole('button', { name: 'Approve runner' }).click();
    await expect(dialog).toContainText('Enter the 8-character code');
    expect(api.requests.filter((request) => request.method === 'POST')).toEqual([]);

    // A wrong code is the server's to refuse, shown on the field.
    await dialog.getByLabel('Code from the runner’s log').fill('AAAA-AAAA');
    await dialog.getByRole('button', { name: 'Approve runner' }).click();
    await expect(dialog).toContainText('That is not the code in the runner’s log.');
    await expect(dialog.getByLabel('Code from the runner’s log')).toBeFocused();

    await dialog.getByLabel('Code from the runner’s log').fill('kdpw 7qxm');
    await dialog.getByRole('button', { name: 'Approve runner' }).click();
    await expect(dialog).toBeHidden();
    const approvals = api.requests.filter((request) => request.path.endsWith('/approve'));
    expect(approvals).toHaveLength(2);
    expect(approvals[1]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(approvals[1]?.headers['idempotency-key']).not.toBe(
      approvals[0]?.headers['idempotency-key'],
    );

    await expect(page.getByText('No runner is waiting.')).toBeVisible();
    const row = page.getByRole('row', { name: /build-box/ });
    await expect(row).toContainText('Idle');
    await expect(row).toContainText('Just now');
  });

  test('revokes a runner after asking', async ({ page }) => {
    const api = await aFakeApi(page, {
      signedIn: true,
      runners: [
        aFakeRunner({ name: 'laptop' }),
        aFakeRunner({
          name: 'old-server',
          status: 'offline',
          last_seen_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
        }),
      ],
    });
    await page.goto('/agents');
    const oldServer = page.getByRole('row', { name: /old-server/ });
    await expect(oldServer).toContainText('Offline');
    await expect(oldServer).toContainText('3 h ago');

    await page.getByRole('button', { name: 'Revoke old-server' }).click();
    const dialog = page.getByRole('dialog', { name: 'Revoke runner' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(api.state.runners).toHaveLength(2);

    await page.getByRole('button', { name: 'Revoke old-server' }).click();
    await dialog.getByRole('button', { name: 'Revoke runner' }).click();
    await expect(dialog).toBeHidden();
    await expect(oldServer).toBeHidden();
    await expect(page.getByRole('row', { name: /laptop/ })).toBeVisible();
    expect(api.state.runners.map((runner) => runner.name)).toEqual(['laptop']);
  });

  test('shows what a working runner is working on, linked to its ticket', async ({ page }) => {
    await aFakeApi(page, {
      signedIn: true,
      runners: [
        aFakeRunner({
          name: 'laptop',
          status: 'working',
          current_job: {
            id: '0193a000-0000-7000-d000-000000000001',
            project_id: 'project-example-1',
            ticket_id: 'ticket-example-1',
            ticket_title: 'Add a health endpoint',
            stage: 'build',
            lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
          },
        }),
        aFakeRunner({ name: 'old-server', status: 'offline' }),
      ],
    });
    await page.goto('/agents');
    const working = page.getByRole('row', { name: /laptop/ });
    await expect(working).toContainText('Working');
    await expect(working.getByRole('link', { name: 'Add a health endpoint' })).toHaveAttribute(
      'href',
      '/projects/project-example-1/tickets/ticket-example-1',
    );
    await expect(working).toContainText('build');
    await expect(page.getByRole('row', { name: /old-server/ })).toContainText('Nothing');
  });

  test('shows a runner’s name only as text', async ({ page }) => {
    const name = '<img src=x onerror=alert(1)>';
    await aFakeApi(page, { signedIn: true, runners: [aFakeRunner({ name })] });
    await page.goto('/agents');
    await expect(page.getByRole('rowheader', { name })).toBeVisible();
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
  });
});

test.describe('agents page for a member', () => {
  test('offers neither approving nor revoking', async ({ page }) => {
    await aFakeApi(page, {
      signedIn: true,
      organizations: [{ id: 'org-example-1', name: 'Example Org', role: 'member' }],
      pairings: [aFakePairing({ name: 'build-box' })],
      runners: [aFakeRunner({ name: 'laptop' })],
    });
    await page.goto('/agents');
    await expect(page.getByRole('listitem').filter({ hasText: 'build-box' })).toBeVisible();
    await expect(page.getByRole('rowheader', { name: 'laptop' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve build-box' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Revoke laptop' })).toHaveCount(0);
  });
});
