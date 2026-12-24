import { releasedContracts } from '@crewboard/role-contracts';
import { err, ok } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { aRun, aWorkspace, block, prompt, type RunOptions } from '../../test-support/role-run.ts';
import type { Workspace } from '../workspace.ts';
import { runBuilder } from './builder.ts';
import { ticketTools } from './role.ts';

/** Runs the builder with a model that gives these replies in turn. */
async function build(
  replies: readonly unknown[],
  files: ReturnType<typeof aWorkspace>,
  options: RunOptions = {},
) {
  const { deps, ...seen } = aRun(replies, files, options);
  return { run: await runBuilder(deps), ...seen, texts: files.texts };
}

const planOf = (...paths: string[]) => ({
  summary: 'Adds a farewell.',
  steps: paths.map((path) => ({ path, change: `Change ${path}.` })),
});

describe('the builder', () => {
  it('chooses files, plans, writes a file a question, and tells the board', async () => {
    const files = aWorkspace({ 'src/a.js': 'old\n', 'README.md': 'About.\n' });
    const { run, questions, said, plans, calls, texts } = await build(
      [
        { files: ['src/a.js', 'src/a.js'] },
        planOf('src/a.js', 'src/b.js'),
        { content: 'new a' },
        { content: 'new b\n' },
      ],
      files,
    );
    expect(run).toEqual(ok(undefined));
    expect(Object.fromEntries(texts)).toEqual({
      ...{ 'src/a.js': 'new a\n', 'src/b.js': 'new b\n', 'README.md': 'About.\n' },
    });
    expect(questions.map(({ name }) => name)).toEqual([
      ...['choose_files', 'plan_steps', 'write_file', 'write_file'],
    ]);
    expect(questions.every(({ text }) => text.startsWith(prompt))).toBe(true);
    const [choose, plan, first, second] = questions.map(({ text }) => text);
    expect(choose).toContain(block('files', 'src/a.js\nREADME.md'));
    expect(plan).toContain(block('file', 'Name: src/a.js\n\nold\n'));
    expect(plan).not.toContain('About.');
    expect(first).toContain(
      block('plan', '1. src/a.js: Change src/a.js.\n2. src/b.js: Change src/b.js.'),
    );
    expect(first).toContain(block('file', 'Name: src/a.js\n\nold\n'));
    // A later step sees what an earlier one wrote.
    expect(second).toContain(block('file', 'Name: src/a.js\n\nnew a\n'));
    expect(second).toContain('does not exist yet');
    expect(said).toEqual(['Adds a farewell.']);
    expect(plans.map((entries) => entries.map(({ status }) => status))).toEqual([
      ['in_progress', 'pending'],
      ['completed', 'in_progress'],
      ['completed', 'completed'],
    ]);
    expect(calls).toEqual([
      ['post_progress', { text: 'Step 1 of 2, src/a.js: Change src/a.js.' }],
      ['post_progress', { text: 'Step 2 of 2, src/b.js: Change src/b.js.' }],
      ['request_review', { summary: 'Adds a farewell.' }],
    ]);
  });

  it('calls only tools that every released builder contract gives', () => {
    for (const { tools } of releasedContracts.builder) {
      expect(tools).toEqual(expect.arrayContaining([...ticketTools]));
    }
  });

  it('asks for no files when there are none', async () => {
    const { run, questions } = await build([planOf('a.js'), { content: 'new' }], aWorkspace({}));
    expect(run.ok).toBe(true);
    expect(questions[0]?.text).toContain('No file was read.');
  });

  it('changes passages of a larger file instead of having it written again', async () => {
    const large = `${'// A line.\n'.repeat(500)}const end = 1;\n`;
    const { run, texts, questions } = await build(
      [
        { files: [] },
        planOf('large.js'),
        { edits: [{ find: '// A line.', replace: '' }] },
        { edits: [{ find: 'end = 1', replace: 'end = 2' }] },
      ],
      aWorkspace({ 'large.js': large }),
    );
    expect(run.ok).toBe(true);
    expect(texts.get('large.js')).toBe(large.replace('end = 1', 'end = 2'));
    expect(questions[3]?.text).toContain('"find" of edit 1 is in the file more than once');
  });

  it.each([
    ['a file that is not listed', [{ files: ['/etc/passwd'] }], '"files.0" is not a name'],
    ['a path that is refused', [{ files: [] }, planOf('no.js')], 'cannot be used: it is refused.'],
    ['a file in two steps', [{ files: [] }, planOf('b.js', 'b.js')], 'in an earlier step too'],
    ['no steps', [{ files: [] }, planOf()], '"steps" is wrong'],
    [
      'an empty summary',
      [{ files: [] }, { ...planOf('b.js'), summary: ' ' }],
      '"summary" must have',
    ],
    ['an empty file', [{ files: [] }, planOf('b.js'), { content: '\n' }], 'would be empty'],
    ['no change', [{ files: [] }, planOf('a.js'), { content: 'old' }], 'the same as before'],
  ])('does not take %s, and fails if nothing better comes', async (_what, replies, why) => {
    const last = replies.at(-1);
    const { run, texts, calls } = await build(
      [...replies, last, last],
      aWorkspace({ 'a.js': 'old\n' }, ['no.js']),
    );
    expect(run).toMatchObject({ ok: false, error: { code: 'InvalidReply' } });
    expect(run.ok ? '' : run.error.message).toContain(why);
    expect(Object.fromEntries(texts)).toEqual({ 'a.js': 'old\n' });
    expect(calls).toEqual([]);
  });

  it('shows the first files that fit, and always the one a step changes', async () => {
    const part = 'x'.repeat(4_000);
    const files = aWorkspace({ '1.js': `1${part}`, '2.js': `2${part}`, '3.js': `3${part}` });
    const { run, questions } = await build(
      [{ files: ['1.js', '2.js', '3.js'] }, planOf('3.js'), { content: 'new' }],
      files,
      { contextTokens: 8_192 },
    );
    expect(run.ok).toBe(true);
    const shown = (at: number) =>
      ['1.js', '2.js', '3.js'].filter((name) => questions[at]?.text.includes(`Name: ${name}\n`));
    expect(shown(1)).toEqual(['1.js', '2.js']);
    expect(shown(2)).toEqual(['1.js', '3.js']);
  });

  it('stops when a file cannot be written', async () => {
    const files = aWorkspace({});
    const error = { code: 'WorkspaceFailed', message: 'No.' } as const;
    const workspace: Workspace = {
      ...files.workspace,
      write: () => Promise.resolve(err(error)),
    };
    const { run, calls } = await build([planOf('a.js'), { content: 'new' }], {
      ...files,
      workspace,
    });
    expect(run).toEqual(err(error));
    expect(calls).toEqual([]);
  });
});
