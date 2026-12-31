import { ok, type Result } from '@crewboard/kernel';
import type { InvalidName } from '../identity/errors.ts';
import {
  parseAcceptanceCriteria,
  type AcceptanceCriterion,
  type InvalidAcceptanceCriteria,
} from './acceptance-criteria.ts';
import type { InvalidTicketDescription, UnknownLane } from './errors.ts';
import {
  parseLane,
  parseTicketDescription,
  parseTicketTitle,
  type Lane,
  type TicketDescription,
  type TicketTitle,
} from './fields.ts';

/** The words of a ticket, as a person typed them. */
export interface TicketText {
  readonly title: string;
  readonly description: string;
  readonly lane: string;
  readonly acceptanceCriteria: readonly string[];
}

export interface ParsedTicketText {
  readonly title: TicketTitle;
  readonly description: TicketDescription;
  readonly lane: Lane;
  readonly acceptanceCriteria: readonly AcceptanceCriterion[];
}

export type InvalidTicketText =
  InvalidName | InvalidTicketDescription | UnknownLane | InvalidAcceptanceCriteria;

export function parseTicketText(text: TicketText): Result<ParsedTicketText, InvalidTicketText> {
  const title = parseTicketTitle(text.title);
  if (!title.ok) {
    return title;
  }
  const description = parseTicketDescription(text.description);
  if (!description.ok) {
    return description;
  }
  const lane = parseLane(text.lane);
  if (!lane.ok) {
    return lane;
  }
  const acceptanceCriteria = parseAcceptanceCriteria(text.acceptanceCriteria);
  if (!acceptanceCriteria.ok) {
    return acceptanceCriteria;
  }
  return ok({
    title: title.value,
    description: description.value,
    lane: lane.value,
    acceptanceCriteria: acceptanceCriteria.value,
  });
}
