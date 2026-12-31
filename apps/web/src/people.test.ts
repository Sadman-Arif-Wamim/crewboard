import { describe, expect, it } from 'vitest';
import type { FormerMember, Member } from './api.ts';
import { namesOf, unknownPeople } from './people.ts';

const at = '2027-01-15T08:00:00.000Z';
const member = (id: string, name: string): Member => ({
  ...{ id, display_name: name, role: 'member', joined_at: at },
});
const former = (id: string, name: string): FormerMember => ({
  ...{ id, display_name: name, left_at: at },
});
const members = [member('me', 'Ada Example'), member('ben', 'Ben Example')];
const left = [former('cy', 'Cy Example')];

describe('namesOf', () => {
  const nameOf = namesOf('me', members, left);

  it('names you, members, and those who left as gone', () => {
    expect(nameOf('me')).toBe('You');
    expect(nameOf('ben')).toBe('Ben Example');
    expect(nameOf('cy')).toBe('Cy Example (left)');
    expect(nameOf('nobody')).toBe('Someone');
  });

  it('writes “you” and “someone” small inside a sentence, and names as they are', () => {
    expect(nameOf('me', 'in a sentence')).toBe('you');
    expect(nameOf('nobody', 'in a sentence')).toBe('someone');
    expect(nameOf('ben', 'in a sentence')).toBe('Ben Example');
  });

  it('names someone in both lists as a member', () => {
    expect(namesOf('me', members, [former('ben', 'Ben Before')])('ben')).toBe('Ben Example');
  });

  it('shows characters that would hide or reorder a name', () => {
    expect(namesOf('me', [member('eve', 'Eve\u202Eexample')], [])('eve')).toBe(
      'Eve⟨U+202E⟩example',
    );
  });
});

describe('unknownPeople', () => {
  it('lists each person neither list names, once', () => {
    expect(unknownPeople(['me', 'ben', 'cy', 'dee', 'dee'], 'me', members, left)).toEqual(['dee']);
  });
});
