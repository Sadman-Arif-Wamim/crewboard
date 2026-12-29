import type { Brand } from '@crewboard/kernel';
import type { ProjectKey } from '../project/project.ts';

/**
 * What people call a ticket: its project's key and its number in the project, such as `DEMO-12`
 * (ADR 0057). It never changes and is never used again. Everything stored names a ticket by its ID.
 */
export type TicketKey = Brand<string, 'TicketKey'>;

/** A project's key, as the database checks it, and a number from 1 on without leading zeros. */
const ticketKeyPattern = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,9}$/;

/** The key of the project's ticket with this number. Throws on a number no ticket can have. */
export function ticketKey(projectKey: ProjectKey, number: number): TicketKey {
  if (!Number.isInteger(number) || number < 1) {
    throw new RangeError(`Expected a ticket number from 1 on, got ${String(number)}.`);
  }
  // Safe: a project's key and a positive integer make a ticket's key.
  return `${projectKey}-${String(number)}` as TicketKey;
}

/** Whether `text`, such as a server's answer to a runner, is a ticket's key. */
export function isTicketKey(text: string): text is TicketKey {
  return ticketKeyPattern.test(text);
}
