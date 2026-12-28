// How a run finds its files in a project with more of them than can be listed.
import { ok } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { aRun, aWorkspace, block, prompt, type RunOptions } from '../../test-support/role-run.ts';
import { questionBytes } from '../limits.ts';
import type { SummaryFolder } from '../summary.ts';
import { chooseFiles } from './role.ts';

const files = { 'README.md': 'About.\n', 'src/a.js': 'a\n', 'src/web/b.js': 'b\n' };
const listed = ['README.md'];
const folder = (path: string, count = 1): SummaryFolder => ({ path, files: count });
const folders = [folder('src/', 2), folder('src/web/')];

async function choose(replies: readonly unknown[], options: RunOptions = { folders }) {
  const { deps, questions } = aRun(replies, aWorkspace(files, [], listed), options);
  const chosen = await chooseFiles(deps, 'to make the change');
  return { chosen, names: questions.map(({ name }) => name), questions };
}

describe('choosing files in a project with more than can be listed', () => {
  it('has the model pick folders, then files below them', async () => {
    const replies = [{ folders: ['src/web/'] }, { files: ['src/web/b.js'] }];
    const { chosen, names, questions } = await choose(replies);
    expect(chosen).toEqual(ok(['src/web/b.js']));
    expect(names).toEqual(['choose_folders', 'choose_files']);
    const [first, second] = questions.map(({ text }) => text);
    expect(first?.startsWith(prompt)).toBe(true);
    expect(first).toContain(block('folders', 'src/ (2)\nsrc/web/ (1)'));
    expect(second).toContain('the files at the project’s top and in the folders you picked.');
    expect(second).toContain(block('files', 'src/web/b.js'));
  });

  it('tells the model when the picked folders have more files than are listed', async () => {
    const project = aWorkspace(files, [], listed);
    const { deps, questions } = aRun([{ folders: ['src/'] }, { files: [] }], project, { folders });
    const listBelow = () => Promise.resolve({ names: ['src/a.js'], cut: true });
    await chooseFiles({ ...deps, workspace: { ...project.workspace, listBelow } }, 'to plan');
    expect(questions[1]?.text).toContain('the folders you picked, though not all of them');
  });

  it('asks a project whose files are all listed nothing new, nor the board', async () => {
    const { deps, questions } = aRun([{ files: ['src/a.js'] }], aWorkspace(files));
    const summaryFolders = () => Promise.reject(new Error('The board was asked.'));
    expect(await chooseFiles({ ...deps, summaryFolders }, 'to plan')).toEqual(ok(['src/a.js']));
    expect(questions.map(({ name }) => name)).toEqual(['choose_files']);
  });

  it('goes on with the files nearest the top without a summary', async () => {
    const without = await choose([{ files: ['README.md'] }], {});
    expect(without.names).toEqual(['choose_files']);
    expect(without.questions[0]?.text).toContain(
      `These are the project’s files, though not all of them: there are more than can be listed.\n\n${block('files', 'README.md')}`,
    );
  });

  it.each([
    ['a summary without folders', []],
    ['a summary whose folders are all gone', [folder('gone/')]],
  ])('does so too with %s', async (_what, none) => {
    const { names } = await choose([{ files: [] }], { folders: none });
    expect(names).toEqual(['choose_files']);
  });

  it('never offers a folder that is gone, and takes none that was not offered', async () => {
    const some = [...folders, folder('gone/')];
    const { names, questions } = await choose(
      [{ folders: ['gone/'] }, { folders: ['../'] }, { folders: ['src'] }, { files: [] }],
      { folders: some },
    );
    expect(questions[0]?.text).not.toContain('gone/');
    expect(questions[1]?.text).toContain('"folders.0" is not a folder from the list.');
    expect(names).toEqual([...Array<string>(3).fill('choose_folders'), 'choose_files']);
    // A slash that the model forgot is no reason to ask again.
    expect(questions[3]?.text).toContain('src/a.js');
  });

  it('takes a folder with the number that the list has behind it', async () => {
    const some = { 'src (2)/a.js': 'a\n', 'src/b.js': 'b\n' };
    const { deps, questions } = aRun(
      [{ folders: ['src/ (1)', 'src (2)'] }, { files: ['src/b.js'] }],
      aWorkspace(some, [], listed),
      { folders: [folder('src/'), folder('src (2)/')] },
    );
    expect(await chooseFiles(deps, 'to plan')).toEqual(ok(['src/b.js']));
    expect(questions[1]?.text).toContain(block('files', 'src/b.js\nsrc (2)/a.js'));
  });

  it.each([
    ['picks no folder', [{ folders: [] }]],
    ['gives no usable reply', [null, null, null]],
  ])('goes on with the files nearest the top when the model %s', async (_what, replies) => {
    const { chosen, questions } = await choose([...replies, { files: ['README.md'] }]);
    expect(chosen).toEqual(ok(['README.md']));
    expect(questions.at(-1)?.text).toContain('These are the project’s files, though');
  });

  it('does so too when the picked folders are gone by then', async () => {
    const project = aWorkspace(files, [], listed);
    const { deps } = aRun([{ folders: ['src/'] }, { files: listed }], project, { folders });
    const listBelow = () => Promise.resolve(undefined);
    const workspace = { ...project.workspace, listBelow };
    expect(await chooseFiles({ ...deps, workspace }, 'to plan')).toEqual(ok(listed));
  });

  it('counts the question among those a run may ask', async () => {
    const { chosen, names } = await choose([{ folders: ['src/'] }], {
      ...{ folders, limits: { questions: 1 } },
    });
    expect(chosen).toMatchObject({ error: { code: 'LimitReached' } });
    expect(names).toEqual(['choose_folders']);
  });

  it('names a folder that the summary does not have without a number', async () => {
    const project = aWorkspace(files, [], listed);
    const { deps, questions } = aRun([{ folders: [] }, { files: [] }], project, { folders });
    const foldersHere = () => Promise.resolve(['src/', 'new/']);
    await chooseFiles({ ...deps, workspace: { ...project.workspace, foldersHere } }, 'to plan');
    expect(questions[0]?.text).toContain(block('folders', 'new/\nsrc/ (2)'));
  });

  it('leaves out the deepest folders first when the model’s context is small', async () => {
    const contextTokens = 8_192;
    const deep = Array.from({ length: 100 }, (_, at) => `src/${'d'.repeat(60)}${String(at)}/`);
    const all = Object.fromEntries(
      ['src/a.js', ...deep.map((at) => `${at}x.js`)].map((at) => [at, '']),
    );
    const { deps, questions } = aRun(
      [{ folders: ['src/'] }, { files: [] }],
      aWorkspace(all, [], listed),
      { contextTokens, folders: [folder('src/', 101), ...deep.map((path) => folder(path))] },
    );
    // A ticket so long that only some of the folders fit beside it.
    const long = `${prompt}\n${'x'.repeat(6_000)}`;
    // Enough room for the files, whose list is made to fit by the workspace.
    const workspace = {
      ...deps.workspace,
      listBelow: (_folders: readonly string[], mostBytes: number) => {
        expect(mostBytes).toBeGreaterThan(0);
        expect(mostBytes).toBeLessThan(questionBytes(contextTokens) - 6_000);
        return Promise.resolve({ names: ['src/a.js'], cut: true });
      },
    };
    expect((await chooseFiles({ ...deps, prompt: long, workspace }, 'to plan')).ok).toBe(true);
    const text = questions[0]?.text ?? '';
    expect(text).toContain('src/ (101)');
    const shown = deep.filter((path) => text.includes(path)).length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(deep.length);
  });

  it('does not ask when not even one folder fits beside the ticket', async () => {
    const { deps, questions } = aRun([], aWorkspace(files, [], listed), {
      ...{ contextTokens: 8_192, folders },
    });
    await chooseFiles({ ...deps, prompt: 'x'.repeat(questionBytes(8_192)) }, 'to plan');
    expect(questions).toEqual([]);
  });
});
