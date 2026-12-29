import type { TicketKey } from './ticket-key.ts';

/** The longest subject, in Unicode code points and with the key: what git's own tools show whole. */
export const maxCommitSubjectLength = 72;

/** Every kind of space and line break. `\s` leaves out one line break that Unicode has: U+0085. */
const spaces = /[\s\p{Z}\u0085]+/gu;

/** Characters nobody sees: control, format and unassigned ones, and those shown as nothing. */
const hidden = /[\p{C}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * The first line of a commit that crewboard makes for a ticket, such as `DEMO-12: Add a health
 * endpoint` (ADR 0057). A title is untrusted text. Here it is always the rest of one line that
 * starts with the ticket's key, so git reads it neither as an option nor as a comment. git takes
 * trailers from a message's last paragraph only, so whoever commits ends the message with
 * crewboard's own, and nothing in a title can be one.
 */
export function commitSubject(key: TicketKey, title: string): string {
  // Spaces again after the hidden characters: one between two spaces leaves both.
  const shown = title.replace(spaces, ' ').replace(hidden, '').replace(/ +/g, ' ').trim();
  if (shown === '') {
    return key;
  }
  const characters = Array.from(`${key}: ${shown}`);
  if (characters.length <= maxCommitSubjectLength) {
    return characters.join('');
  }
  const kept = characters.slice(0, maxCommitSubjectLength - 1).join('');
  return `${kept.trimEnd()}…`;
}

/** The trailers that end the message of every commit crewboard makes for a ticket's run. */
export const ticketTrailer = 'Crewboard-Ticket';
export const runTrailer = 'Crewboard-Run';
