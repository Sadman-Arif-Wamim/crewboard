import { aFakeApi, aFakeProject, aFakeSummary } from '../support/fake-api.ts';
import { expect, test } from '../support/test.ts';

test.describe('projects', () => {
  test('shows the pipeline file to add when crewboard runs another test command', async ({
    page,
  }) => {
    const project = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    api.state.summaries.set(project.id, aFakeSummary());
    await page.goto(`/projects/${project.id}`);
    const advice = page.getByRole('region', { name: /^crewboard runs another test command/ });
    await expect(advice).toContainText('Makefile speaks for make test');
    await expect(advice.getByText('"version": 1')).toBeHidden();
    await advice.getByText('.crewboard/pipeline.json').click();
    await expect(advice.getByText('"version": 1')).toBeVisible();
  });

  test('the empty board offers to create the first project', async ({ page }) => {
    await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    await expect(page.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
    await expect(page.getByRole('complementary')).toContainText('None yet');
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page.getByRole('dialog', { name: 'Create project' })).toBeVisible();
  });

  test('creates a project from a seed, shows it setting up, then ready', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    await page.getByRole('button', { name: 'Create project' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create project' });

    await dialog.getByLabel('Name').fill('Checkout service');
    // The key follows the name until it is edited.
    await expect(dialog.getByLabel('Key')).toHaveValue('CS');
    // Empty first, then the seeds the API lists, with their titles and descriptions.
    const startingPoints = dialog.getByRole('radio');
    await expect(startingPoints).toHaveCount(3);
    await expect(dialog.getByRole('radio', { name: /^Empty repository/ })).toBeChecked();
    await dialog.getByRole('radio', { name: /^Node\.js starter/ }).check();
    await expect(dialog).toContainText('A small Node.js project with tests and no dependencies.');
    await dialog.getByRole('button', { name: 'Create project' }).click();

    await expect(dialog).toBeHidden();
    const [creation] = api.projectCreations;
    expect(creation?.body).toEqual({ name: 'Checkout service', key: 'CS', seed: 'node-starter' });
    expect(creation?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);

    const project = api.state.projects[0];
    await expect(page).toHaveURL(`/projects/${project?.id ?? ''}`);
    await expect(page.getByRole('heading', { name: 'Setting up the repository' })).toBeVisible();
    const link = page.getByRole('link', { name: /^Checkout service/ });
    await expect(link).toContainText('Setting up');

    // The list is read again while a repository is setting up, so readiness shows by itself.
    if (project !== undefined) {
      project.repository_status = 'ready';
    }
    await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(link).not.toContainText('Setting up');
  });

  test('imports a repository, says why it failed, and tries again', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    await page.getByRole('button', { name: 'Create project' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create project' });
    await dialog.getByLabel('Name').fill('Checkout service');
    await dialog.getByRole('radio', { name: /^Import a repository/ }).check();
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog).toBeHidden();
    expect(api.projectCreations[0]?.body).toEqual({
      ...{ name: 'Checkout service', key: 'CS', import: true },
    });

    const link = page.getByRole('link', { name: /^Checkout service/ });
    await expect(link).toContainText('Not imported');
    const panel = page.getByRole('region', { name: 'Import a repository' });
    await expect(panel).toContainText('git bundle create project.bundle HEAD main');
    // The operator allows no host, so there is no address to give.
    await expect(panel.getByRole('textbox')).toHaveCount(0);
    await expect(panel).toContainText('Runners that are set up for it install dependencies');
    await panel.getByRole('button', { name: 'Import' }).click();
    await expect(panel.getByRole('alert')).toHaveText('Choose the bundle file.');
    await expect(panel.getByLabel('Bundle file')).toBeFocused();
    const file = { name: 'project.bundle', mimeType: '', buffer: Buffer.from('example') };
    await panel.getByLabel('Bundle file').setInputFiles(file);
    await panel.getByRole('button', { name: 'Import' }).click();
    await expect(page.getByRole('heading', { name: 'Importing the repository' })).toBeVisible();

    const project = api.state.projects[0];
    const attempt = project?.import?.attempt;
    if (project === undefined || attempt === undefined || attempt === null) {
      throw new Error('Expected an import to have started.');
    }
    Object.assign(attempt, {
      ...{ status: 'failed', phase: null, reason: 'no_commits', ended_at: attempt.requested_at },
      message: 'Example: the bundle has no commits.',
    });
    await expect(panel).toContainText('Example: the bundle has no commits.', { timeout: 10_000 });
    await expect(link).toContainText('Import failed');

    await panel.getByLabel('Bundle file').setInputFiles(file);
    await panel.getByRole('button', { name: 'Import' }).click();
    await expect(page.getByRole('heading', { name: 'Importing the repository' })).toBeVisible();
    expect(new Set(api.uploads).size).toBe(2);
    project.repository_status = 'ready';
    await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('link', { name: /^Download main/ })).toHaveAttribute(
      'href',
      new RegExp(`/projects/${project.id}/bundle$`),
    );
  });

  test('imports from an address on a host the operator allowed', async ({ page }) => {
    const project = aFakeProject({
      name: 'Checkout service',
      import: { max_bytes: 1024 * 1024, allowed_hosts: ['git.example.com'], attempt: null },
    });
    const api = await aFakeApi(page, { signedIn: true, projects: [project] });
    await page.goto(`/projects/${project.id}`);
    const panel = page.getByRole('region', { name: 'Import a repository' });
    const address = panel.getByRole('textbox', { name: 'Repository address' });
    const send = panel.getByRole('button', { name: 'Import from address' });
    await expect(address).toHaveAccessibleDescription(/git\.example\.com/);

    // An address with a password in it never leaves the page.
    await address.fill('https://me:example-secret@git.example.com/team/project.git');
    await send.click();
    await expect(panel.getByRole('alert')).toContainText('Leave the username and password out');
    await expect(address).toBeFocused();
    expect(api.clones).toEqual([]);

    const url = 'https://git.example.com/team/project.git';
    await address.fill(url);
    await send.click();
    const importing = page.getByRole('region', { name: 'Importing the repository' });
    await expect(importing).toContainText(url);
    expect(api.clones).toMatchObject([{ body: { url } }]);
    expect(api.clones[0]?.idempotencyKey).not.toBe('');

    const attempt = api.state.projects[0]?.import?.attempt;
    if (attempt === undefined || attempt === null) {
      throw new Error('Expected an import to have started.');
    }
    Object.assign(attempt, { phase: 'fetching', bytes: 3 * 1024 * 1024 });
    await expect(importing).toContainText('3 MiB received so far', { timeout: 10_000 });
    Object.assign(attempt, {
      ...{ status: 'failed', phase: null, reason: 'redirected', message: 'Example: it moved.' },
      ended_at: attempt.requested_at,
    });
    await expect(panel).toContainText('Example: it moved.', { timeout: 10_000 });
    await expect(panel).toContainText(url);
    await expect(address).toBeVisible();
  });

  test('sends an empty repository without a seed', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    await page.getByRole('button', { name: 'Create project' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create project' });
    await dialog.getByLabel('Name').fill('Docs');
    await dialog.getByLabel('Key').fill('docs');
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog).toBeHidden();
    expect(api.projectCreations.map((creation) => creation.body)).toEqual([
      { name: 'Docs', key: 'DOCS' },
    ]);
  });

  test('shows a taken key on the key field, and sends a changed project under a new key', async ({
    page,
  }) => {
    const api = await aFakeApi(page, {
      signedIn: true,
      projects: [aFakeProject({ key: 'CS', name: 'Customer support', repository_status: 'ready' })],
    });
    await page.goto('/board');
    await page.getByRole('button', { name: 'New project' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create project' });
    await dialog.getByLabel('Name').fill('Checkout service');
    await dialog.getByRole('button', { name: 'Create project' }).click();

    const key = dialog.getByLabel('Key');
    await expect(key).toHaveAttribute('aria-invalid', 'true');
    await expect(key).toHaveAccessibleDescription(/Another project already uses this key/);

    await key.fill('CHECKOUT');
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog).toBeHidden();
    const [refused, created] = api.projectCreations;
    expect(created?.idempotencyKey).not.toBe(refused?.idempotencyKey);
    await expect(page.getByRole('link', { name: /^Checkout service/ })).toBeVisible();
  });

  test('checks the name and key before sending', async ({ page }) => {
    const api = await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    await page.getByRole('button', { name: 'Create project' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create project' });
    await dialog.getByRole('button', { name: 'Create project' }).click();
    await expect(dialog.getByLabel('Name')).toBeFocused();
    await expect(dialog.getByLabel('Name')).toHaveAccessibleDescription('Enter a name.');
    expect(api.projectCreations).toEqual([]);
  });

  test('opens the first project from the board, and lists every project', async ({ page }) => {
    const first = aFakeProject({ name: 'Checkout service', repository_status: 'ready' });
    const second = aFakeProject({ name: 'Docs site' });
    await aFakeApi(page, { signedIn: true, projects: [first, second] });
    await page.goto('/board');
    await expect(page).toHaveURL(`/projects/${first.id}`);
    await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(
      'Checkout service',
    );

    await page.getByRole('link', { name: /^Docs site/ }).click();
    await expect(page.getByRole('heading', { name: 'Setting up the repository' })).toBeVisible();
    await expect(page.getByRole('link', { name: /^Docs site/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('closes the dialog on Escape and returns focus to the button that opened it', async ({
    page,
  }) => {
    await aFakeApi(page, { signedIn: true });
    await page.goto('/board');
    const opener = page.getByRole('button', { name: 'New project' });
    await opener.click();
    await expect(page.getByRole('dialog', { name: 'Create project' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(opener).toBeFocused();
  });
});
