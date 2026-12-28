import { releasedContracts } from '@crewboard/role-contracts';
import { ok } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { aRun, aWorkspace, block, prompt, type RunOptions } from '../../test-support/role-run.ts';
import { runQa, type QaDeps } from './qa.ts';
import { ticketTools } from './role.ts';

const files = { 'a.js': 'a\n', 'b.js': 'b\n', 'README.md': 'About.\n' };
const nothing = { verdict: 'nothing_found', summary: 'It does what it should.', corrections: [] };
const correct = (...paths: string[]) => ({
  ...{ verdict: 'corrections', summary: 'It forgets the name.' },
  corrections: paths.map((path) => ({ path, change: `Fix ${path}.` })),
});

async function check(
  replies: readonly unknown[],
  changed: QaDeps['changed'] = { names: ['a.js', 'b.js'], total: 2 },
  options: RunOptions = {},
) {
  const project = aWorkspace(files, ['no.js']);
  const { deps, ...seen } = aRun(replies, project, options);
  return { run: await runQa({ ...deps, changed }), ...seen, texts: project.texts };
}

describe('the QA role', () => {
  it('shows the model the changed files, and changes nothing when it finds nothing', async () => {
    const { run, questions, calls, said, texts } = await check([nothing]);
    expect(run).toEqual(ok(undefined));
    expect(questions).toHaveLength(1);
    const [question] = questions;
    expect(question?.name).toBe('check_work');
    expect(question?.text.startsWith(prompt)).toBe(true);
    expect(question?.text).toContain(block('file', 'Name: a.js\n\na\n'));
    expect(question?.text).toContain(block('file', 'Name: b.js\n\nb\n'));
    expect(question?.text).not.toContain('About.');
    expect(Object.fromEntries(texts)).toEqual(files);
    expect(said).toEqual(['It does what it should.']);
    // It asks for no review and claims no approval.
    expect(calls).toEqual([
      [
        'post_progress',
        {
          text: 'Changed files shown to the model: 2 of 2. It found nothing to correct, which is no proof that nothing is wrong.',
        },
      ],
    ]);
  });

  it('writes the corrections as a builder writes its steps', async () => {
    const { run, questions, calls, texts } = await check([
      correct('a.js', 'new.js'),
      { content: 'fixed' },
      { content: 'new' },
    ]);
    expect(run.ok).toBe(true);
    expect(questions.map(({ name }) => name)).toEqual(['check_work', 'write_file', 'write_file']);
    expect(Object.fromEntries(texts)).toEqual({ ...files, 'a.js': 'fixed\n', 'new.js': 'new\n' });
    expect(calls).toEqual([
      [
        'post_progress',
        { text: 'Changed files shown to the model: 2 of 2. Files it wants corrected: 2.' },
      ],
      ['post_progress', { text: 'Step 1 of 2, a.js: Fix a.js.' }],
      ['post_progress', { text: 'Step 2 of 2, new.js: Fix new.js.' }],
      ['request_review', { summary: 'It forgets the name.' }],
    ]);
  });

  it('calls only tools that every released QA contract gives', () => {
    for (const { tools } of releasedContracts.qa) {
      expect(tools).toEqual(expect.arrayContaining([...ticketTools]));
    }
  });

  it.each([
    ['nothing found, with corrections', { ...correct('a.js'), verdict: 'nothing_found' }, 'agree'],
    ['corrections, but none named', { ...nothing, verdict: 'corrections' }, 'do not agree'],
    ['a verdict of its own', { ...nothing, verdict: 'approved' }, '"verdict" is wrong'],
    ['no reason', { ...nothing, summary: ' ' }, '"summary" must have'],
    ['a path that is refused', correct('no.js'), '"corrections.0.path" cannot be used'],
    ['nothing', null, 'its shape is wrong'],
  ])('never takes for a check a reply that says %s', async (_what, reply, why) => {
    const { run, calls, texts } = await check([reply, reply, reply]);
    expect(run).toMatchObject({ error: { code: 'InvalidReply' } });
    expect(run.ok ? '' : run.error.message).toContain(why);
    expect(calls).toEqual([]);
    expect(Object.fromEntries(texts)).toEqual(files);
  });

  it('says how much of the change the model was not shown', async () => {
    const { questions, calls } = await check([nothing], {
      names: ['a.js', '../outside.js', 'deleted.js'],
      total: 212,
    });
    expect(questions[0]?.text).toContain('Files that the work changed: 212. These are the ones');
    expect(questions[0]?.text).not.toContain('outside.js');
    expect(JSON.stringify(calls)).toContain('model: 1 of 212.');
  });

  it('shows changed files that are not among those listed, and corrects them', async () => {
    const project = aWorkspace(files, [], ['README.md']);
    const replies = [correct('b.js'), { content: 'fixed' }];
    const { deps, questions } = aRun(replies, project);
    const run = await runQa({ ...deps, changed: { names: ['b.js'], total: 1 } });
    expect(run).toEqual(ok(undefined));
    expect(questions[0]?.text).toContain(block('file', 'Name: b.js\n\nb\n'));
    expect(project.texts.get('b.js')).toBe('fixed\n');
  });

  it('reads no more changed files than leave steps for the check', async () => {
    const names = Array.from({ length: 20 }, (_, at) => `${String(at)}.js`);
    const project = aWorkspace(Object.fromEntries(names.map((name) => [name, 'x\n'])));
    const { deps, calls } = aRun([nothing], project, { limits: { calls: 10 } });
    const read: string[] = [];
    const workspace = {
      ...project.workspace,
      read: (name: string) => {
        read.push(name);
        return project.workspace.read(name);
      },
    };
    await runQa({ ...deps, workspace, changed: { names, total: 20 } });
    expect(read).toEqual(names.slice(0, 5));
    expect(JSON.stringify(calls)).toContain('model: 5 of 20.');
  });

  it('fails when it can show none of the change, instead of passing unseen work', async () => {
    const { run, questions, calls } = await check([nothing], { names: ['large.bin'], total: 1 });
    expect(run).toMatchObject({ error: { code: 'WorkspaceFailed' } });
    expect(run.ok ? '' : run.error.message).toContain('the work was not checked');
    expect([questions, calls]).toEqual([[], []]);
  });

  it('has the model choose the files when the client does not name the changed ones', async () => {
    const project = aWorkspace(files);
    const { deps, questions, calls } = aRun([{ files: ['b.js'] }, nothing], project);
    const run = await runQa({ ...deps, changed: undefined });
    expect(run.ok).toBe(true);
    expect(questions.map(({ name }) => name)).toEqual(['choose_files', 'check_work']);
    expect(questions[1]?.text).toContain('These are the files you asked to read.');
    expect(JSON.stringify(calls)).toContain('of its own choice: 1.');
  });
});
