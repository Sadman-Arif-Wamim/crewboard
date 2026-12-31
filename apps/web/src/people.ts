import type { FormerMember, Member } from './api.ts';
import { visibleText } from './review.ts';

/** Names a person by their ID: at the start of a line, or `'in a sentence'`, where “you” is small. */
export type NameOf = (userId: string, where?: 'in a sentence') => string;

/** What someone is called whom neither list names, or before the lists are read. */
export const unnamed = 'Someone';

/**
 * Names the people of one organization. Events and records hold IDs only, so the names are today's:
 * a member's own, or the one somebody had when they left. Names are untrusted and not unique, and
 * only ever text.
 */
export function namesOf(
  myUserId: string,
  members: readonly Member[],
  formerMembers: readonly FormerMember[],
): NameOf {
  const names = new Map<string, string>([
    ...formerMembers.map(
      ({ id, display_name: name }) => [id, `${visibleText(name)} (left)`] as const,
    ),
    ...members.map(({ id, display_name: name }) => [id, visibleText(name)] as const),
  ]);
  return (userId, where) => {
    const inSentence = where === 'in a sentence';
    if (userId === myUserId) {
      return inSentence ? 'you' : 'You';
    }
    return names.get(userId) ?? (inSentence ? unnamed.toLowerCase() : unnamed);
  };
}

/** Which of `userIds` neither list names: people who joined or left since the lists were read. */
export function unknownPeople(
  userIds: readonly string[],
  myUserId: string,
  members: readonly Member[],
  formerMembers: readonly FormerMember[],
): readonly string[] {
  const known = new Set([
    myUserId,
    ...members.map(({ id }) => id),
    ...formerMembers.map(({ id }) => id),
  ]);
  return [...new Set(userIds)].filter((id) => !known.has(id));
}
