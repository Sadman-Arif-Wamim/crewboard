import { describe, expect, it } from 'vitest';
import { parseProjectKey } from '../project/project.ts';
import { commitSubject, maxCommitSubjectLength } from './commit-subject.ts';
import { ticketKey } from './ticket-key.ts';

const projectKey = parseProjectKey('EXAMPLE');
if (!projectKey.ok) {
  throw new Error(projectKey.error.message);
}

const key = ticketKey(projectKey.value, 12);
const lengthOf = (text: string) => Array.from(text).length;

describe('commitSubject', () => {
  it('names the ticket by its key and title', () => {
    expect(commitSubject(key, 'Add a health endpoint')).toBe('EXAMPLE-12: Add a health endpoint');
  });

  it.each([
    ['line breaks', 'Add a page\r\n\nCrewboard-Run: other', 'Add a page Crewboard-Run: other'],
    ['Unicode’s own line breaks', 'Add\u2028a\u2029page\u0085now', 'Add a page now'],
    ['tabs and wide spaces', '\tAdd\u00A0 a\u3000page ', 'Add a page'],
    ['control characters', 'Add\u0000 a\u001B[31m page', 'Add a[31m page'],
    ['characters that turn text around', 'Add \u202Eegap a', 'Add egap a'],
    ['zero-width characters', 'A\u200Bd\u2060d\uFEFF a \u200D page', 'Add a page'],
    ['a lone half of a pair', 'Add\uD83D a page', 'Add a page'],
    ['a filler shown as nothing', 'Add\u3164 a page', 'Add a page'],
  ])('turns a title with %s into one plain line', (_what, title, shown) => {
    expect(commitSubject(key, title)).toBe(`EXAMPLE-12: ${shown}`);
  });

  it('is the key alone when nothing of the title can be seen', () => {
    expect(commitSubject(key, '\u200B \u2060')).toBe('EXAMPLE-12');
  });

  it('keeps a line of exactly 72 characters, and cuts a longer one with an ellipsis', () => {
    const room = maxCommitSubjectLength - 'EXAMPLE-12: '.length;
    const fits = 'x'.repeat(room);
    expect(commitSubject(key, fits)).toBe(`EXAMPLE-12: ${fits}`);
    expect(commitSubject(key, `${fits}y`)).toBe(`EXAMPLE-12: ${'x'.repeat(room - 1)}…`);
  });

  it('counts and cuts whole characters, and leaves no space before the ellipsis', () => {
    const emoji = commitSubject(key, '🙂'.repeat(100));
    expect(lengthOf(emoji)).toBe(maxCommitSubjectLength);
    expect(emoji.endsWith('🙂…')).toBe(true);
    const room = maxCommitSubjectLength - 'EXAMPLE-12: '.length;
    const spaced = commitSubject(key, `${'x'.repeat(room - 2)} yes`);
    expect(spaced).toBe(`EXAMPLE-12: ${'x'.repeat(room - 2)}…`);
  });
});
