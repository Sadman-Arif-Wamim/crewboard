import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseProjectKey } from '../project/project.ts';
import { commitSubject, maxCommitSubjectLength } from './commit-subject.ts';
import { ticketKey } from './ticket-key.ts';

const projectKey = parseProjectKey('EXAMPLE');
if (!projectKey.ok) {
  throw new Error(projectKey.error.message);
}

/** Any text at all, with more of what could end a line, hide or look like a command. */
const title = fc
  .array(
    fc.oneof(
      fc.string({ unit: 'binary' }),
      fc.constantFrom('\n', '\r', '\u2028', '\u0085', '\u202E', '\u200B', '\u0000', '\uD800'),
      fc.constantFrom('--amend', '-m', '#', 'Crewboard-Run: x', 'Signed-off-by: x', ' ', 'word'),
    ),
  )
  .map((parts) => parts.join(''));
const number = fc.integer({ min: 1, max: 2_147_483_647 });

describe('commitSubject, whatever the title', () => {
  it('is one short line that starts with the key', () => {
    fc.assert(
      fc.property(title, number, (text, ticket) => {
        const key = ticketKey(projectKey.value, ticket);
        const subject = commitSubject(key, text);
        expect(subject === key || subject.startsWith(`${key}: `)).toBe(true);
        expect(Array.from(subject).length).toBeLessThanOrEqual(maxCommitSubjectLength);
        // Nothing hidden, and only plain spaces: never at an end, never two together.
        expect(subject).not.toMatch(/[\p{C}\p{Default_Ignorable_Code_Point}]/u);
        expect(subject.replaceAll(' ', '')).not.toMatch(/[\s\p{Z}]/u);
        expect(subject).not.toMatch(/^ | $| {2}/);
      }),
    );
  });

  it('does not change when it is cleaned again', () => {
    fc.assert(
      fc.property(title, number, (text, ticket) => {
        const key = ticketKey(projectKey.value, ticket);
        const subject = commitSubject(key, text);
        expect(commitSubject(key, subject.slice(key.length + 2))).toBe(subject);
      }),
    );
  });
});
