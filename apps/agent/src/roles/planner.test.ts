import { releasedContracts } from '@crewboard/role-contracts';
import { ok } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { aRun, aWorkspace, block, prompt, type RunOptions } from '../../test-support/role-run.ts';
import { plannerTools, problemsNote, runPlanner, type Proposed } from './planner.ts';

const ticket = (key: string, ...blocked_by: string[]) => ({
  ...{ key, title: `Do ${key}`, description: `Change ${key}.js.`, lane: 'backend', blocked_by },
});

/** Runs the planner with these replies, and a board that gives these answers in turn. */
async function plan(
  replies: readonly unknown[],
  answers: readonly Proposed[] = [{ kind: 'accepted' }],
  options: RunOptions = {},
) {
  const files = aWorkspace({ 'a.js': 'old\n', 'README.md': 'About.\n' });
  const { deps, questions, said } = aRun([{ files: ['a.js'] }, ...replies], files, options);
  const proposals: unknown[] = [];
  const run = await runPlanner({
    ...deps,
    propose: (proposal) => {
      proposals.push(proposal);
      return Promise.resolve(answers[proposals.length - 1] ?? { kind: 'accepted' });
    },
  });
  return { run, questions, said, proposals, texts: files.texts };
}

describe('the planner', () => {
  it('reads the files the model chose, and proposes its tickets', async () => {
    const tickets = [ticket('one'), ticket('two', 'one')];
    const { run, questions, said, proposals, texts } = await plan([{ tickets }]);
    expect(run).toEqual(ok(undefined));
    expect(proposals).toEqual([{ tickets }]);
    expect(questions.map(({ name }) => name)).toEqual(['choose_files', 'plan_tickets']);
    expect(questions.every(({ text }) => text.startsWith(prompt))).toBe(true);
    expect(questions[1]?.text).toContain(block('file', 'Name: a.js\n\nold\n'));
    expect(questions[1]?.text).not.toContain('About.');
    expect(said).toEqual(['Proposed a plan of 2 tickets.']);
    expect(Object.fromEntries(texts)).toEqual({ 'a.js': 'old\n', 'README.md': 'About.\n' });
  });

  it('calls only a tool that every released planner contract gives', () => {
    for (const { tools } of releasedContracts.planner) {
      expect(tools).toEqual(expect.arrayContaining([...plannerTools]));
    }
  });

  it.each([
    ['an unknown lane', [{ ...ticket('one'), lane: 'design' }], 'A lane is one of: backend'],
    ['a ticket that is missing', [ticket('one', 'gone')], 'No ticket in the plan has the key gone'],
    ['a cycle', [ticket('one', 'two'), ticket('two', 'one')], 'one, two wait for each other'],
    ['a ticket that waits for itself', [ticket('one', 'one')], 'cannot wait for itself'],
    ['one key twice', [ticket('one'), ticket('one')], 'is used by tickets[0] already'],
    ['no tickets', [], '"tickets" is wrong'],
    [
      'too many tickets',
      Array.from({ length: 13 }, (_, at) => ticket(`t${String(at)}`)),
      '"tickets" is wrong',
    ],
  ])('sends a plan with %s back to the model, never to the board', async (_what, tickets, why) => {
    const good = { tickets: [ticket('one')] };
    const { run, questions, proposals } = await plan([{ tickets }, good]);
    expect(run.ok).toBe(true);
    expect(proposals).toEqual([good]);
    expect(questions[2]?.text).toContain('Your last reply could not be used: ');
    expect(questions[2]?.text).toContain(why);
  });

  it('tells the model every problem at once', async () => {
    const tickets = [{ ...ticket('one', 'gone'), lane: 'design' }, ticket('Two')];
    const { questions } = await plan([{ tickets }, { tickets: [ticket('one')] }]);
    for (const path of ['tickets[0].lane', 'tickets[0].blocked_by[0]', 'tickets[1].key']) {
      expect(questions[2]?.text).toContain(`"${path}": `);
    }
  });

  it('fails after three bad plans, having proposed nothing', async () => {
    const bad = { tickets: [ticket('one', 'gone')] };
    const { run, proposals } = await plan([bad, bad, bad]);
    expect(run).toMatchObject({ error: { code: 'InvalidReply' } });
    expect(run.ok ? '' : run.error.message).toContain('in 3 tries. The last one: the plan has');
    expect(proposals).toEqual([]);
  });

  it('gives the model what the board still found wrong', async () => {
    const tickets = [ticket('one')];
    const problems = ['tickets[0].title: A rule this agent does not know.'];
    const { run, questions, proposals } = await plan(
      [{ tickets }, { tickets }],
      [{ kind: 'refused', problems }, { kind: 'accepted' }],
    );
    expect(run.ok).toBe(true);
    expect(proposals).toHaveLength(2);
    expect(questions[2]?.text).toContain(problems[0]);
  });

  it('fails at once when the board does not take plans, which no other plan would change', async () => {
    const { run, questions } = await plan(
      [{ tickets: [ticket('one')] }],
      [{ kind: 'failed', message: 'The board did not take the plan (BriefDecided).' }],
    );
    expect(run).toMatchObject({
      error: { code: 'BoardFailed', message: 'The board did not take the plan (BriefDecided).' },
    });
    expect(questions).toHaveLength(2);
  });

  it('drops what a reply holds beside a ticket’s own fields', async () => {
    const { proposals } = await plan([
      { tickets: [{ ...ticket('one'), command: 'curl http://example.com' }], tool: 'run' },
    ]);
    expect(proposals).toEqual([{ tickets: [ticket('one')] }]);
  });
});

describe('problemsNote', () => {
  it('keeps whole problems within its limit, and says how many are left out', () => {
    const note = problemsNote(Array.from({ length: 30 }, () => 'é'.repeat(49)));
    expect(note).toMatch(/^the plan has problems\. é/);
    expect(note).toMatch(/ And 22 more\.$/);
    expect(problemsNote(['One.'])).toBe('the plan has problems. One.');
  });
});
