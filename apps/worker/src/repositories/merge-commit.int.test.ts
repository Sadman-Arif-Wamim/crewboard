// Real git on temporary repositories: no database or Temporal, so this runs anywhere git does.
import type { MergeOutcome, MergeWork } from '@crewboard/app';
import { exampleTicketKey } from '@crewboard/app/testing';
import { commitSubject, parseTicketTitle, type CommitId } from '@crewboard/domain';
import { GitFailed, type Git } from '@crewboard/git';
import { OrgId, ProjectId, RunId, TicketId } from '@crewboard/kernel';
import { systemIdGenerator as ids } from '@crewboard/kernel/system';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aRepository, commitIdOf, type TestRepository } from '../test-support/repository.ts';
import { ApprovedCommitMissing, projectMain } from './merge-commit.ts';

const signal = () => AbortSignal.timeout(20_000);

let project: { readonly orgId: OrgId; readonly projectId: ProjectId };
let repository: TestRepository;
let first: CommitId;

beforeEach(async () => {
  project = { orgId: OrgId.generate(ids), projectId: ProjectId.generate(ids) };
  repository = await aRepository(project);
  first = repository.first;
});

afterEach(() => repository.remove());

const inRepository = (...args: readonly string[]) => repository.run(...args);
const main = () => inRepository('rev-parse', 'refs/heads/main');
const parentsOf = async (commit: string) =>
  (await inRepository('rev-list', '--parents', '-1', commit)).split(' ').slice(1);
const fileAt = (commit: string, path: string) => inRepository('show', `${commit}:${path}`);

/** What crewboard calls the ticket of a merge; the title is a person's or an agent's. */
function named(title: string): MergeWork['ticketName'] {
  const parsed = parseTicketTitle(title);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return { key: exampleTicketKey(12), title: parsed.value };
}

/** A run's work: `files` written on top of `base`, as one commit the repository holds. */
async function work(files: Readonly<Record<string, string>>, base = first): Promise<MergeWork> {
  return {
    ...{ ...project, ticketId: TicketId.generate(ids), runId: RunId.generate(ids) },
    commit: await repository.commit(files, base),
    ticketName: named('Add a health endpoint'),
  };
}

const merge = (request: MergeWork, through: Git = repository.git) =>
  projectMain({ git: through, reposDir: repository.reposDir }).merge(request, signal());
const findMerge = (request: MergeWork) => projectMain(repository).findMerge(request, signal());

async function merged(request: MergeWork): Promise<CommitId> {
  const outcome = await merge(request);
  if (outcome.kind !== 'merged') {
    throw new Error('Expected a clean merge.');
  }
  return outcome.mergeCommit;
}

/** Git, with `before` run ahead of the first command that starts with `subcommand`. */
function gitWith(subcommand: string, before: () => Promise<unknown>): Git {
  let due = true;
  return {
    run: async (args, options) => {
      if (due && args.includes(subcommand)) {
        due = false;
        await before();
      }
      return repository.git.run(args, options);
    },
  };
}

describe('merging approved work', () => {
  it('makes one merge commit, even where main could move straight to the work', async () => {
    const request = await work({ 'a.txt': 'one\n' });
    const mergeCommit = await merged(request);
    expect(await main()).toBe(mergeCommit);
    expect(await parentsOf(mergeCommit)).toEqual([first, request.commit]);
    expect(await fileAt('main', 'a.txt')).toBe('one');
    expect(await inRepository('log', '-1', '--format=%an <%ae>%n%B', mergeCommit)).toBe(
      [
        'crewboard <crewboard@crewboard.invalid>',
        ...['EXAMPLE-12: Add a health endpoint', ''],
        ...[`Crewboard-Ticket: ${request.ticketId}`, `Crewboard-Run: ${request.runId}`],
      ].join('\n'),
    );
  });

  it.each([
    ['a trailer', 'Crewboard-Run: 0193a000-0000-7000-8000-000000000000'],
    ['an option', '--amend -m "Another message" --author=Someone'],
    ['a comment', '# nothing to see'],
    ['a scissors line', '# ------------------------ >8 ------------------------'],
    ['hidden characters', 'Add\u202E a\u200B page\u00AD'],
    ['more than a line holds', 'Add a health endpoint that answers '.repeat(5)],
  ])('keeps a title that looks like %s on the first line', async (_what, title) => {
    const request = { ...(await work({ 'a.txt': 'one\n' })), ticketName: named(title) };
    const mergeCommit = await merged(request);
    const shown = (format: string) => inRepository('log', '-1', `--format=${format}`, mergeCommit);
    const subject = await shown('%s');
    expect(subject).toBe(commitSubject(request.ticketName.key, title));
    expect(subject.startsWith('EXAMPLE-12: ')).toBe(true);
    expect(await shown('%an')).toBe('crewboard');
    // What git itself reads as trailers: crewboard's own, and nothing of the title's.
    expect(await shown('%(trailers:only,unfold)')).toBe(
      `Crewboard-Ticket: ${request.ticketId}\nCrewboard-Run: ${request.runId}`,
    );
    expect(await merged(request)).toBe(mergeCommit);
  });

  it('finds a merge that the release before made, by its trailer', async () => {
    const request = await work({ 'a.txt': 'one\n' });
    const tree = await inRepository('rev-parse', `${request.commit}^{tree}`);
    const older = await inRepository(
      ...['commit-tree', tree, '-p', first, '-p', request.commit],
      ...['-m', `Merge ticket ${request.ticketId}`],
      ...['-m', `Crewboard-Ticket: ${request.ticketId}\nCrewboard-Run: ${request.runId}`],
    );
    await inRepository('update-ref', 'refs/heads/main', older);
    expect(await merged(request)).toBe(older);
  });

  it('brings together work of two tickets built on the same commit', async () => {
    const [one, two] = [await work({ 'a.txt': 'one\n' }), await work({ 'b.txt': 'two\n' })];
    const before = await merged(one);
    const after = await merged(two);
    expect(await parentsOf(after)).toEqual([before, two.commit]);
    expect([await fileAt('main', 'a.txt'), await fileAt('main', 'b.txt')]).toEqual(['one', 'two']);
    expect(await inRepository('rev-list', '--count', '--first-parent', '--merges', 'main')).toBe(
      '2',
    );
  });

  it('merges only the commit it is given, wherever the run’s branch points', async () => {
    const approved = await work({ 'a.txt': 'approved\n' });
    const later = await work({ 'a.txt': 'never approved\n' }, approved.commit);
    await inRepository(
      ...['update-ref', `refs/heads/crewboard/${approved.ticketId}/${approved.runId}`],
      later.commit,
    );
    await merged(approved);
    expect(await fileAt('main', 'a.txt')).toBe('approved');
  });

  it('answers a replayed merge with the first, with later work on top of it', async () => {
    const request = await work({ 'a.txt': 'one\n' });
    expect(await findMerge(request)).toBeUndefined();
    const mergeCommit = await merged(request);
    expect(await merged(request)).toBe(mergeCommit);
    const last = await merged(await work({ 'b.txt': 'two\n' }));
    expect(await merged(request)).toBe(mergeCommit);
    expect(await findMerge(request)).toBe(mergeCommit);
    expect(await main()).toBe(last);
    // Another run never takes this one's merge for its own, whatever its commit.
    expect(await findMerge({ ...request, runId: RunId.generate(ids) })).toBeUndefined();
  });

  it('leaves main alone on a conflict, and says what conflicted with which commit', async () => {
    const [one, two] = [
      await work({ 'src/a.txt': 'one\n', 'café.txt': 'one\n' }),
      await work({ 'src/a.txt': 'two\n', 'café.txt': 'two\n', 'b.txt': 'fine\n' }),
    ];
    const before = await merged(one);
    const outcome: MergeOutcome = await merge(two);
    expect(outcome).toMatchObject({ kind: 'conflicted', mainCommit: before });
    const summary = outcome.kind === 'conflicted' ? outcome.summary : '';
    expect(summary).toContain('Files in conflict:\n');
    expect(summary).toContain('\n- src/a.txt\n');
    expect(summary).toContain('CONFLICT (add/add): Merge conflict in src/a.txt');
    expect(summary).not.toContain('- b.txt');
    expect(await main()).toBe(before);
    expect(await findMerge(two)).toBeUndefined();
  });

  it('keeps the summary of a large conflict within its limit', async () => {
    const files = (text: string) =>
      Object.fromEntries(
        Array.from({ length: 300 }, (_, n) => [`${'x'.repeat(60)}-${String(n)}.txt`, text]),
      );
    const [one, two] = [await work(files('one\n')), await work(files('two\n'))];
    await merged(one);
    const outcome = await merge(two);
    expect(outcome.kind === 'conflicted' && outcome.summary.length).toBe(16_000);
  });

  it('never overwrites a main that moved during the merge; the next attempt merges with it', async () => {
    const [one, two] = [await work({ 'a.txt': 'one\n' }), await work({ 'b.txt': 'two\n' })];
    let moved: CommitId | undefined;
    const racing = gitWith('update-ref', async () => {
      moved = await merged(one);
    });
    await expect(merge(two, racing)).rejects.toBeInstanceOf(GitFailed);
    expect(await main()).toBe(moved);
    expect(await parentsOf(await merged(two))).toEqual([moved, two.commit]);
  });

  it('refuses a commit the repository does not hold, and never finds it merged', async () => {
    const request = { ...(await work({ 'a.txt': 'one\n' })), commit: commitIdOf('c'.repeat(40)) };
    await expect(merge(request)).rejects.toBeInstanceOf(ApprovedCommitMissing);
    expect(await findMerge(request)).toBeUndefined();
    expect(await main()).toBe(first);
  });

  it('throws when the repository is missing, for the next attempt to find it', async () => {
    const request = { ...(await work({})), projectId: ProjectId.generate(ids) };
    await expect(merge(request)).rejects.toBeInstanceOf(GitFailed);
    await expect(findMerge(request)).rejects.toBeInstanceOf(GitFailed);
  });
});
