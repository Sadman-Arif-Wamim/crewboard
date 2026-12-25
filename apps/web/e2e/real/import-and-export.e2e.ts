// Against the real stack: a repository made here goes in as a bundle through the project page, and
// comes out again the same (ADRs 0051 and 0052). Nothing is fetched from the internet.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '../support/test.ts';
import { signUp } from './gate-support.ts';

const execute = promisify(execFile);
let folder: string;

/** git with nothing of this machine's configuration, and an example identity. */
async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const identity = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
  const { stdout } = await execute('git', [...identity, ...args], {
    ...{ cwd, timeout: 30_000 },
    env: {
      ...{ PATH: process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  });
  return stdout.trim();
}

test.beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-import-'));
});

test.afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

test('imports a repository from a bundle, and downloads the same one', async ({ page }) => {
  test.setTimeout(120_000);
  const source = join(folder, 'source');
  // Its branch is not called main: an import makes it main.
  await git(folder, 'init', '--quiet', '--initial-branch=trunk', source);
  for (const text of ['first', 'second']) {
    await writeFile(join(source, 'README.md'), text);
    await git(source, 'add', '--all');
    await git(source, 'commit', '--quiet', '--message', text);
  }
  await git(source, 'branch', 'left-out');
  const bundle = join(folder, 'project.bundle');
  await git(source, 'bundle', 'create', '--quiet', bundle, 'HEAD', '--branches');

  await signUp(page);
  await page.getByRole('button', { name: 'Create project' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create project' });
  await dialog.getByLabel('Name').fill('Imported project');
  await dialog.getByRole('radio', { name: /^Import a repository/ }).check();
  await dialog.getByRole('button', { name: 'Create project' }).click();

  const panel = page.getByRole('region', { name: 'Import a repository' });
  await panel.getByLabel('Bundle file').setInputFiles(join(source, 'README.md'));
  await panel.getByRole('button', { name: 'Import' }).click();
  await expect(panel.getByRole('alert')).toContainText('This file is not a git bundle.');
  await panel.getByLabel('Bundle file').setInputFiles(bundle);
  await panel.getByRole('button', { name: 'Import' }).click();
  await expect(page.getByRole('heading', { name: 'No tickets yet' })).toBeVisible({
    timeout: 60_000,
  });

  const downloading = page.waitForEvent('download');
  await page.getByRole('link', { name: /^Download main/ }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('ip.bundle');
  const saved = join(folder, 'saved.bundle');
  await download.saveAs(saved);
  const clone = join(folder, 'clone');
  await git(folder, 'clone', '--quiet', saved, clone);
  expect(await git(clone, 'rev-list', 'HEAD')).toBe(await git(source, 'rev-list', 'HEAD'));
  expect(await git(clone, 'branch', '--all', '--format=%(refname)')).toBe(
    ['refs/heads/main', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'].join('\n'),
  );
  expect(await readFile(join(clone, 'README.md'), 'utf8')).toBe('second');
});
