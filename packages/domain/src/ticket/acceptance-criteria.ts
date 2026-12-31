import { err, ok, type Brand, type DomainError, type Result } from '@crewboard/kernel';
import type { TicketDescription } from './fields.ts';
import { visibleLine } from './visible-line.ts';

/** One thing that must be true of a ticket's finished work: one visible line of untrusted text. */
export type AcceptanceCriterion = Brand<string, 'AcceptanceCriterion'>;

/** The most criteria a ticket has. The database checks the same. */
export const maxAcceptanceCriteria = 10;
/** The longest criterion, in Unicode code points. */
export const maxAcceptanceCriterionLength = 200;

/** There are too many criteria, or one is blank, too long, not one line or holds hidden characters. */
export type InvalidAcceptanceCriteria = DomainError<'InvalidAcceptanceCriteria'>;

/** Parses a ticket's acceptance criteria, in the order given. */
export function parseAcceptanceCriteria(
  input: readonly string[],
): Result<readonly AcceptanceCriterion[], InvalidAcceptanceCriteria> {
  if (input.length > maxAcceptanceCriteria) {
    return err({
      code: 'InvalidAcceptanceCriteria',
      message: `A ticket has at most ${String(maxAcceptanceCriteria)} acceptance criteria.`,
    });
  }
  const criteria: AcceptanceCriterion[] = [];
  for (const [index, text] of input.entries()) {
    const line = visibleLine(text, maxAcceptanceCriterionLength);
    if (line === undefined) {
      return err({
        code: 'InvalidAcceptanceCriteria',
        message: `Acceptance criterion ${String(index + 1)} must be one line of 1 to ${String(maxAcceptanceCriterionLength)} characters, without hidden characters.`,
      });
    }
    // Safe: the check above is the definition of a valid criterion.
    criteria.push(line as AcceptanceCriterion);
  }
  return ok(criteria);
}

/**
 * The description an agent reads: the ticket's own, then its acceptance criteria as its last lines.
 * Version 3 of the builder's and QA's contracts describes this list (ADR 0058), so its shape changes
 * only with a new version.
 *
 * All of it is untrusted text. crewboard writes only the line that says how many criteria follow and
 * the number each starts with. A criterion is one line, so none can start a line of its own and pass
 * for the list's end, a heading or a tag.
 */
export function descriptionForAgent(
  description: TicketDescription,
  criteria: readonly AcceptanceCriterion[],
): string {
  if (criteria.length === 0) {
    return description;
  }
  const list = [
    `Acceptance criteria (${String(criteria.length)}):`,
    ...criteria.map((criterion, index) => `${String(index + 1)}. ${criterion}`),
  ].join('\n');
  return description === '' ? list : `${description}\n\n${list}`;
}
