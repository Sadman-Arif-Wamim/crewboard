import { err, ok, type Brand, type Result } from '@crewboard/kernel';
import type { InvalidName } from '../identity/errors.ts';
import { parseName } from '../identity/names.ts';
import type { InvalidTicketDescription, UnknownLane } from './errors.ts';

/** A ticket's title, by the rules every name follows. */
export type TicketTitle = Brand<string, 'TicketTitle'>;

/** What a ticket asks for, in the words of whoever wrote it. It may be empty. */
export type TicketDescription = Brand<string, 'TicketDescription'>;

/** Every lane, in the order the board shows them. The database checks the same list. */
export const lanes = ['backend', 'frontend', 'infra', 'docs'] as const;

/**
 * The kind of work a ticket needs, and so which specialist picks it up, such as `backend`. QA is
 * not a lane: it is a pipeline stage every ticket goes through, whatever its lane.
 */
export type Lane = (typeof lanes)[number];

/** The longest description, in Unicode code points, as the database checks it. */
export const maxTicketDescriptionLength = 10_000;

/** Control characters other than tab, line feed and carriage return. */
const controlCharacterOtherThanLineBreaks = /(?![\t\n\r])\p{Cc}/u;

/** Parses a ticket title: trimmed, 1 to 200 characters, no control characters. */
export function parseTicketTitle(input: string): Result<TicketTitle, InvalidName> {
  const title = parseName('ticketTitle', input);
  // Safe: parseName is the definition of a valid ticket title.
  return title.ok ? ok(title.value as TicketTitle) : title;
}

/**
 * Parses a ticket description: normalized to NFC and trimmed, at most 10,000 characters. Tabs and
 * line breaks are kept; other control characters, such as NUL, are refused.
 */
export function parseTicketDescription(
  input: string,
): Result<TicketDescription, InvalidTicketDescription> {
  const description = input.normalize('NFC').trim();
  if (
    Array.from(description).length > maxTicketDescriptionLength ||
    controlCharacterOtherThanLineBreaks.test(description)
  ) {
    return err({
      code: 'InvalidTicketDescription',
      message: `The ticket description must be at most ${String(maxTicketDescriptionLength)} characters, without control characters other than tabs and line breaks.`,
    });
  }
  // Safe: the checks above are the definition of a valid description.
  return ok(description as TicketDescription);
}

function isLane(name: string): name is Lane {
  return lanes.some((lane) => lane === name);
}

/** Parses a lane. Names are compared exactly, with no trimming or case folding. */
export function parseLane(input: string): Result<Lane, UnknownLane> {
  if (!isLane(input)) {
    return err({
      code: 'UnknownLane',
      message: `There is no lane named ${JSON.stringify(input)}. Choose one of: ${lanes.join(', ')}.`,
    });
  }
  return ok(input);
}
