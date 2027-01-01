import { addSavedPasskey, addVirtualAuthenticator } from '../support/authenticator.ts';
import {
  aFakeApi,
  aFakeMember,
  aFakePairing,
  aFakeProject,
  aFakeRunner,
  aFakeTicket,
  aLinkToken,
  exampleOrganizations,
} from '../support/fake-api.ts';
import { aFakeRunJob, fakeMessages } from '../support/fake-plans.ts';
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
    await expect(page.getByText('No runners are paired yet.')).toBeVisible();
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

  test('removes a member', async ({ page }) => {
    const ben = aFakeMember({ display_name: 'Ben Example' });
    await aFakeApi(page, { signedIn: true, otherMembers: [ben] });
    await page.goto('/members');
    await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeFocused();
    await expect(page.getByRole('row', { name: /Ben Example/ })).toBeVisible();
    await tabTo(page, 'Remove… Ben Example');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Remove member' });
    await expect(dialog).toBeVisible();

    // Escape changes nothing and gives focus back to the button.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Remove… Ben Example' })).toBeFocused();
    await page.keyboard.press('Enter');
    await tabTo(page, 'Remove member');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Removed Ben Example.');
    await expect(page.getByRole('heading', { name: 'People in Example Org' })).toBeFocused();
  });

  test('makes and revokes an invite, then joins with another', async ({ page }) => {
    const token = aLinkToken();
    await aFakeApi(page, {
      signedIn: true,
      links: new Map([
        [
          token,
          { organization: { id: 'org-demo-2', name: 'Demo Labs' }, invited_by: 'Ben Example' },
        ],
      ]),
    });
    await page.goto('/members');
    await expect(page.getByText('There are no open invites.')).toBeVisible();
    await tabTo(page, 'Create invite link');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('table', { name: 'Open invites' })).toBeVisible();
    await tabTo(page, /^Revoke the invite by Ada Example/);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeFocused();

    await page.goto(`/join#${token}`);
    await expect(page.getByRole('heading', { name: 'You’re invited' })).toBeFocused();
    await tabTo(page, 'Join');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/board');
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
    await expect(dialog.getByRole('radio', { name: /^Import a repository/ })).toBeChecked();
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

  test('moves between the board’s cards and columns with the arrow keys', async ({ page }) => {
    const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
    const titles = {
      firstDraft: 'Add a health endpoint',
      secondDraft: 'Log each request',
      building: 'Rate-limit sign-in',
      firstDone: 'Create the repository',
      lastDone: 'Choose a licence',
    };
    await aFakeApi(page, {
      signedIn: true,
      projects: [project],
      tickets: [
        aFakeTicket(project, 'draft', { title: titles.firstDraft }),
        aFakeTicket(project, 'draft', { title: titles.secondDraft }),
        aFakeTicket(project, 'in_progress', { title: titles.building }),
        aFakeTicket(project, 'done', { title: titles.firstDone }),
        aFakeTicket(project, 'done', { title: 'Write the readme' }),
        aFakeTicket(project, 'done', { title: titles.lastDone }),
      ],
    });
    const card = (title: string) => page.getByRole('link', { name: title });
    const press = async (key: string, title: string) => {
      await page.keyboard.press(key);
      await expect(card(title)).toBeFocused();
      await expectVisibleFocus(page);
    };

    await page.goto(`/projects/${project.id}`);
    await expect(page).toHaveURL(`/projects/${project.id}`);
    await expect(page.getByRole('heading', { name: 'Checkout service board' })).toBeFocused();
    // The tickets load after the heading takes focus; Tab only once the cards are there.
    await expect(card(titles.lastDone)).toBeVisible();
    await tabTo(page, new RegExp(`^${titles.firstDraft}`));

    await press('ArrowDown', titles.secondDraft);
    // Ready is empty, so the next column with cards is In progress, at its only card.
    await press('ArrowRight', titles.building);
    // In QA and In review are empty too.
    await press('ArrowRight', titles.firstDone);
    await press('End', titles.lastDone);
    await press('Home', titles.firstDone);
    await press('ArrowLeft', titles.building);
    await press('ArrowUp', titles.building);

    // The board is one Tab stop, and it remembers the card focus was on. Before it comes the button
    // that writes a ticket.
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('button', { name: 'New ticket' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(card(titles.building)).toBeFocused();

    // Enter opens the ticket's panel, focus moves into it, and Escape brings it back.
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(
      page.getByRole('dialog').getByRole('heading', { name: titles.building }),
    ).toBeFocused();
    await tabTo(page, 'Close', { backwards: true });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(card(titles.building)).toBeFocused();
  });

  test('opens the new-brief dialog and closes it with Escape, back on its button', async ({
    page,
  }) => {
    const project = aFakeProject({ name: 'Greeting service', repository_status: 'ready' });
    await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(`/projects/${project.id}`);
    await expect(page.getByRole('heading', { name: 'Greeting service board' })).toBeFocused();
    await tabTo(page, 'New brief');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'New brief' });
    await expect(dialog.getByLabel('Title')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'New brief' })).toBeFocused();
  });

  test('reaches a run’s session log and scrolls it from the keyboard', async ({ page }) => {
    const project = aFakeProject({ name: 'Greeting service', repository_status: 'ready' });
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    const runId = '0193c000-0000-7000-8000-00000000d001';
    const job = aFakeRunJob();
    api.plans.runs.push({
      id: runId,
      project_id: project.id,
      subject: {
        ...{ kind: 'ticket', ticket_id: '0193a000-0000-7000-9000-0000000000ff' },
        ...{ ticket_key: 'DEMO-1', ticket_title: 'Add a health endpoint' },
      },
      jobs: [job],
    });
    api.plans.progress.set(job.id, fakeMessages(300));
    api.plans.endedJobs.add(job.id);
    await page.goto(`/runs/${runId}`);
    const log = page.getByRole('log', { name: 'Agent session' });
    await expect(log).toContainText('Step 300');

    await tabTo(page, 'Agent session');
    await expect(log).toBeFocused();
    await page.keyboard.press('Home');
    await expect(log.getByText('Step 1', { exact: true })).toBeVisible();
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

  test('approves a runner by its code, then revokes another', async ({ page }) => {
    const api = await aFakeApi(page, {
      signedIn: true,
      pairings: [aFakePairing({ name: 'build-box', code: 'KDPW7QXM' })],
      runners: [aFakeRunner({ name: 'old-server' })],
    });
    await page.goto('/agents');
    await expect(page.getByRole('heading', { name: 'Agents and runs' })).toBeFocused();

    await tabTo(page, 'Approve build-box');
    await page.keyboard.press('Enter');
    const approve = page.getByRole('dialog', { name: 'Approve runner' });
    await expect(approve.getByLabel('Code from the runner’s log')).toBeFocused();
    await expectVisibleFocus(page);
    await page.keyboard.type('kdpw-7qxm');
    await tabTo(page, 'Approve runner');
    await page.keyboard.press('Enter');
    await expect(approve).toBeHidden();
    // The Approve button left with the request, so focus moves to its section, and says why.
    await expect(page.getByRole('heading', { name: 'Waiting for approval' })).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: 'Approved' })).toHaveText(
      'Approved build-box. It will be listed under Runners once it connects.',
    );
    await expect(page.getByRole('row', { name: /build-box/ })).toBeVisible();

    await tabTo(page, 'Revoke old-server');
    await page.keyboard.press('Enter');
    const revoke = page.getByRole('dialog', { name: 'Revoke runner' });
    await expect(revoke).toBeVisible();
    await tabTo(page, 'Revoke runner');
    await page.keyboard.press('Enter');
    await expect(revoke).toBeHidden();
    // The Revoke button left with the runner, so focus moves to the Runners section.
    await expect(page.getByRole('heading', { name: 'Runners', exact: true })).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: 'Revoked' })).toHaveText(
      'Revoked old-server.',
    );
    await expect(page.getByRole('row', { name: /old-server/ })).toBeHidden();
    // Tab continues from the section, with visible focus, to the runner that remains.
    await tabTo(page, 'Revoke build-box');
    expect(api.state.runners.map((runner) => runner.name)).toEqual(['build-box']);
  });

  test('closes the approve dialog with Escape, back on its button', async ({ page }) => {
    await aFakeApi(page, { signedIn: true, pairings: [aFakePairing({ name: 'build-box' })] });
    await page.goto('/agents');
    await expect(page.getByRole('heading', { name: 'Agents and runs' })).toBeFocused();
    await tabTo(page, 'Approve build-box');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Approve runner' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Approve build-box' })).toBeFocused();
  });
});
