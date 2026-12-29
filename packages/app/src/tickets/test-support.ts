// What tests of this package, and of the apps through `@crewboard/app/testing`, call a ticket.
import { parseProjectKey, ticketKey, type TicketKey } from '@crewboard/domain';

/** The key of the ticket with this number in an example project, such as `EXAMPLE-1`. */
export function exampleTicketKey(number = 1): TicketKey {
  const project = parseProjectKey('EXAMPLE');
  if (!project.ok) {
    throw new Error(project.error.message);
  }
  return ticketKey(project.value, number);
}
