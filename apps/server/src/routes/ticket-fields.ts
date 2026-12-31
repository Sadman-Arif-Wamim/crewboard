// What a request says of a ticket's text and links, for creating one and for editing a draft. The
// limits here are generous: the domain parses each field, and its messages say what is allowed.
import {
  lanes,
  maxAcceptanceCriteria,
  maxAcceptanceCriterionLength,
  maxLabelLength,
  maxNameLength,
  maxTicketDescriptionLength,
} from '@crewboard/domain';
import { ok, TicketId, type InvalidId, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** The most blockers one request may name. A ticket can have more, added one by one. */
const maxBlockersInRequest = 500;

export const labelField = z.string().max(maxLabelLength * 4);

export const ticketFields = {
  title: z.string().max(maxNameLength * 4),
  description: z
    .string()
    .max(maxTicketDescriptionLength * 4)
    .describe('What the ticket asks for. It may be empty.'),
  // Any string, so an unknown lane gets the domain's UnknownLane rather than a schema error.
  lane: z
    .string()
    .max(100)
    .describe(`One of: ${lanes.join(', ')}. QA is not a lane but a stage of every pipeline.`),
  acceptance_criteria: z
    .array(z.string().max(maxAcceptanceCriterionLength * 4))
    .max(100)
    .describe(
      `What must be true of the finished work: at most ${String(maxAcceptanceCriteria)}, each one line of at most ${String(maxAcceptanceCriterionLength)} characters. The builder and QA read them with the description.`,
    ),
  blocker_ids: z
    .array(z.string())
    .max(maxBlockersInRequest)
    .describe('The tickets of the same project it waits for, by ID.'),
};

/** The IDs a request names, or the first that is not one. */
export function blockerIdsOf(ids: readonly string[]): Result<readonly TicketId[], InvalidId> {
  const parsed: TicketId[] = [];
  for (const id of ids) {
    const ticketId = TicketId.parse(id);
    if (!ticketId.ok) {
      return ticketId;
    }
    parsed.push(ticketId.value);
  }
  return ok(parsed);
}
