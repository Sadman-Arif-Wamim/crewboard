// What a person writes of a ticket, before it is sent (ADR 0058). The server's rules are repeated as
// hints, so most mistakes show at once. The server still decides, and its answer is shown the same way.
import type { Refusal, Ticket, TicketFields } from './api.ts';

export const lanes = [
  'backend',
  'frontend',
  'infra',
  'docs',
] as const satisfies readonly Ticket['lane'][];

export const maxTitleLength = 200;
export const maxDescriptionLength = 10_000;
export const maxCriteria = 10;
export const maxCriterionLength = 200;

/** The form as typed. The criteria are one text, a criterion on each line. */
export interface TicketForm {
  readonly title: string;
  readonly description: string;
  readonly lane: Ticket['lane'];
  readonly criteria: string;
  readonly blockerIds: readonly string[];
}

export const emptyTicketForm: TicketForm = {
  ...{ title: '', description: '', lane: 'backend', criteria: '', blockerIds: [] },
};

export function formOf(ticket: Ticket): TicketForm {
  return {
    title: ticket.title,
    description: ticket.description,
    lane: ticket.lane,
    criteria: ticket.acceptance_criteria.join('\n'),
    blockerIds: ticket.blocker_ids,
  };
}

/** What is sent for a form: blank lines between criteria are only for reading. */
export function fieldsOf(form: TicketForm): TicketFields {
  return {
    title: form.title.trim(),
    description: form.description,
    lane: form.lane,
    acceptanceCriteria: form.criteria
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== ''),
    blockerIds: form.blockerIds,
  };
}

/** Code points, as the server counts them, so an emoji counts once. */
function codePoints(text: string): number {
  return Array.from(text).length;
}

export type TicketField = 'title' | 'description' | 'criteria' | 'blockers';
/** The fields in the order the form shows them. */
export const ticketFieldOrder = ['title', 'description', 'criteria', 'blockers'] as const;
export type TicketFieldErrors = Partial<Record<TicketField, string>>;

/** Why a ticket cannot be sent, field by field; empty when it can. */
export function checkTicket(fields: TicketFields): TicketFieldErrors {
  const errors: TicketFieldErrors = {};
  if (fields.title === '') {
    errors.title = 'Give the ticket a title.';
  } else if (codePoints(fields.title) > maxTitleLength) {
    errors.title = `Keep the title to ${String(maxTitleLength)} characters.`;
  }
  if (codePoints(fields.description) > maxDescriptionLength) {
    errors.description = `Keep the description to ${String(maxDescriptionLength)} characters.`;
  }
  const { acceptanceCriteria } = fields;
  const tooLong = acceptanceCriteria.findIndex((line) => codePoints(line) > maxCriterionLength);
  if (acceptanceCriteria.length > maxCriteria) {
    errors.criteria = `Keep it to ${String(maxCriteria)} criteria. There are ${String(acceptanceCriteria.length)}.`;
  } else if (tooLong !== -1) {
    errors.criteria = `Keep each criterion to ${String(maxCriterionLength)} characters. Number ${String(tooLong + 1)} is longer.`;
  }
  return errors;
}

/**
 * What a ticket still lacks for the agents that will work from it. It is advice: a ticket without a
 * description or criteria can be marked Ready.
 */
export function missingBeforeReady(
  fields: Pick<TicketFields, 'title' | 'description' | 'acceptanceCriteria'>,
): readonly string[] {
  return [
    ...(fields.title === '' ? ['A title.'] : []),
    ...(fields.description.trim() === '' ? ['A description that says what to build.'] : []),
    ...(fields.acceptanceCriteria.length === 0
      ? ['Acceptance criteria: QA checks the work against each one.']
      : []),
  ];
}

export type TicketRefusal =
  /** Shown beside a field. */
  | { readonly kind: 'field'; readonly field: TicketField; readonly message: string }
  /** Somebody changed the draft first: the person's text stays, and they may load the new version. */
  | { readonly kind: 'changed'; readonly message: string }
  | { readonly kind: 'form'; readonly message: string };

/** Why the server refused a new ticket or an edit, and where to say so. */
export function refusalOfTicket(refusal: Refusal): TicketRefusal {
  const field = (name: TicketField, message: string): TicketRefusal => ({
    ...{ kind: 'field', field: name, message },
  });
  switch (refusal.code) {
    case 'InvalidName':
      return field('title', refusal.detail ?? 'The title can’t be used as it is.');
    case 'InvalidTicketDescription':
      return field('description', refusal.detail ?? 'The description can’t be used as it is.');
    case 'InvalidAcceptanceCriteria':
      return field('criteria', refusal.detail ?? 'The criteria can’t be used as they are.');
    case 'CycleDetected':
      return field('blockers', 'Those tickets would wait for each other, so none could start.');
    case 'SelfDependency':
      return field('blockers', 'A ticket can’t wait for itself.');
    case 'TicketChanged':
      return {
        kind: 'changed',
        message:
          'Somebody changed this ticket while you were editing it. Nothing was saved, and your text is still here. Copy what you want to keep, then load the new version.',
      };
    case 'TicketNotDraft':
      return {
        kind: 'form',
        message:
          'This ticket is no longer a draft, so its text can’t be changed. Nothing was saved, and your text is still here to copy.',
      };
    case 'TicketNotFound':
    case 'ProjectNotFound':
      return { kind: 'form', message: refusal.detail ?? 'This ticket no longer exists.' };
    case undefined:
    default:
      return { kind: 'form', message: 'The ticket wasn’t saved. Try again.' };
  }
}

/** Why the server refused to mark a ticket Ready, in words. */
export function refusalOfReady(refusal: Refusal): string {
  switch (refusal.code) {
    case 'TicketChanged':
      return 'Somebody changed this ticket since you opened this. Go back, read it again, then mark it Ready.';
    case 'RepositoryNotReady':
      return 'The project’s repository is not ready. Mark the ticket Ready once it is.';
    case 'TicketNotDraft':
    case 'InvalidTransition':
      return 'This ticket is no longer a draft: somebody marked it Ready already.';
    case undefined:
    default:
      return 'The ticket wasn’t marked Ready. Try again.';
  }
}

/**
 * One write as sent, with its Idempotency-Key. The same write sent again after a failure reuses the
 * key, so the server answers the first attempt instead of writing twice.
 */
export interface SentWrite {
  readonly what: string;
  readonly key: string;
}

/** The write to send for `what`: the last one again if it is the same. */
export function writeToSend(
  last: SentWrite | undefined,
  what: unknown,
  newKey: () => string,
): SentWrite {
  const fingerprint = JSON.stringify(what);
  return last?.what === fingerprint ? last : { what: fingerprint, key: newKey() };
}
