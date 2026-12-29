import { aFakeApi, aFakePairing, aFakeRunner, fakeRoleLimits } from '../support/fake-api.ts';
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
            ticket_key: 'DEMO-1',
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
    await expect(
      working.getByRole('link', { name: 'DEMO-1 Add a health endpoint' }),
    ).toHaveAttribute('href', '/projects/project-example-1/tickets/ticket-example-1');
    await expect(working).toContainText('build');
    await expect(page.getByRole('row', { name: /old-server/ })).toContainText('Nothing');
  });

  test('says when a runner takes no jobs because its sandbox image is old', async ({ page }) => {
    const outdated = aFakeRunner({ name: 'laptop', engines: [], problem: 'sandbox_outdated' });
    await aFakeApi(page, { signedIn: true, runners: [outdated, aFakeRunner({ name: 'server' })] });
    await page.goto('/agents');
    const words = 'Its sandbox image must be rebuilt';
    await expect(page.getByRole('row', { name: /laptop/ })).toContainText(words);
    await expect(page.getByRole('row', { name: /server/ })).not.toContainText(words);
  });

  test('shows a runner’s name only as text', async ({ page }) => {
    const name = '<img src=x onerror=alert(1)>';
    await aFakeApi(page, { signedIn: true, runners: [aFakeRunner({ name })] });
    await page.goto('/agents');
    await expect(page.getByRole('rowheader', { name })).toBeVisible();
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
  });
});

test.describe('engines for each role', () => {
  const runners = [
    aFakeRunner({ name: 'laptop', engines: ['alt-sim', 'sim'] }),
    aFakeRunner({ name: 'broken', engines: [] }),
  ];

  test('shows each runner’s engines, and lets an admin edit each role’s', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, runners });
    await page.goto('/agents');
    await expect(page.getByRole('row', { name: /laptop/ })).toContainText('alt-sim, sim');
    await expect(page.getByRole('row', { name: /broken/ })).toContainText('None work');

    const section = page.getByRole('region', { name: 'Engines for each role' });
    await section.getByRole('button', { name: 'Edit engines' }).click();
    await expect(section.getByLabel('Planner')).toBeFocused();
    await expect(section).toContainText('Your runners offer: alt-sim, sim.');

    // A mistake is caught before sending.
    await section.getByLabel('Builder').fill('Alt Sim');
    await section.getByRole('button', { name: 'Save engines' }).click();
    await expect(section).toContainText('“Alt Sim” is not an engine’s name');
    await expect(section.getByLabel('Builder')).toBeFocused();
    expect(api.requests.filter((request) => request.method === 'PUT')).toEqual([]);

    await section.getByLabel('Builder').fill('alt-sim, sim');
    await section.getByRole('button', { name: 'Save engines' }).click();
    await expect(section.getByRole('status')).toHaveText('Engines saved.');
    await expect(section.getByRole('definition').nth(1)).toHaveText('alt-sim, sim');
    expect(api.state.agentProfile).toMatchObject({ revision: 1, builder: ['alt-sim', 'sim'] });
  });

  test('lets an admin change what one run of a role may use', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, runners });
    await page.goto('/agents');
    const section = page.getByRole('region', { name: 'Engines for each role' });
    await expect(section).toContainText('60 minutes, 300 steps, 64 MiB of output');
    await section.getByRole('button', { name: 'Edit engines' }).click();
    const steps = section
      .getByRole('group', { name: 'Most that one QA run may use' })
      .getByLabel('Steps');

    await steps.fill('many');
    await section.getByRole('button', { name: 'Save engines' }).click();
    await expect(steps).toBeFocused();
    await expect(steps).toHaveAccessibleDescription(/a whole number from 1 to 10,000/);

    await steps.fill('120');
    await section.getByRole('button', { name: 'Save engines' }).click();
    await expect(section).toContainText('60 minutes, 120 steps, 64 MiB of output');
    expect(api.state.agentProfile.limits.qa.steps).toBe(120);
  });

  test('shows what someone else saved meanwhile, instead of overwriting it', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true, runners });
    await page.goto('/agents');
    const section = page.getByRole('region', { name: 'Engines for each role' });
    await section.getByRole('button', { name: 'Edit engines' }).click();
    api.state.agentProfile = {
      ...{ revision: 1, planner: ['sim'], builder: ['sim'], qa: ['alt-sim'] },
      limits: fakeRoleLimits,
    };
    await section.getByLabel('Builder').fill('alt-sim');
    await section.getByRole('button', { name: 'Save engines' }).click();
    await expect(section.getByRole('alert')).toContainText('Someone else changed the engines');
    await expect(section.getByLabel('Builder')).toHaveValue('sim');
    await expect(section.getByLabel('QA')).toHaveValue('alt-sim');
    expect(api.state.agentProfile.revision).toBe(1);
  });

  test('says when no paired runner has a role’s engine, and offers a member no editing', async ({
    page,
  }) => {
    await aFakeApi(page, {
      signedIn: true,
      organizations: [{ id: 'org-example-1', name: 'Example Org', role: 'member' }],
      runners: [aFakeRunner({ name: 'laptop' })],
      agentProfile: {
        ...{ revision: 1, planner: ['sim'], builder: ['alt-sim'], qa: ['sim'] },
        limits: fakeRoleLimits,
      },
    });
    await page.goto('/agents');
    const section = page.getByRole('region', { name: 'Engines for each role' });
    await expect(section.getByText('No paired runner has this yet')).toHaveCount(1);
    await expect(section.getByRole('button', { name: 'Edit engines' })).toHaveCount(0);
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
