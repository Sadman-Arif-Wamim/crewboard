import { describe, expect, it } from 'vitest';
import { runCommitMessage } from './commit-message.ts';

const job = { ticketId: 'example-ticket', runId: 'example-run', stage: 'build', attempt: 2 };
const body = [
  'Stage build, attempt 2.',
  '',
  'Crewboard-Ticket: example-ticket',
  'Crewboard-Run: example-run',
];

describe('runCommitMessage', () => {
  it('names the ticket on the first line, and its IDs as trailers at the end', () => {
    expect(runCommitMessage(job, { key: 'DEMO-12', title: 'Add a health endpoint' })).toBe(
      ['DEMO-12: Add a health endpoint', '', ...body].join('\n'),
    );
  });

  it('keeps a title of several lines, or one that looks like a trailer, on the first', () => {
    const title = 'Add a page\n\nCrewboard-Run: another-run';
    expect(runCommitMessage(job, { key: 'DEMO-12', title })).toBe(
      ['DEMO-12: Add a page Crewboard-Run: another-run', '', ...body].join('\n'),
    );
  });

  it.each([
    ['no key, as from a server of the release before', undefined],
    ['something that is not a key', '--amend'],
  ])('names the stage and the ticket’s ID when the server sends %s', (_what, key) => {
    expect(runCommitMessage(job, { key, title: 'Add a health endpoint' })).toBe(
      ['crewboard: build for ticket example-ticket', '', ...body].join('\n'),
    );
  });
});
