import { err, ok, type Brand, type DomainError, type Result } from '@crewboard/kernel';
import { visibleLine, withoutJoiners } from './visible-line.ts';

/** What a label is called, as whoever first used it in the project wrote it. */
export type LabelName = Brand<string, 'LabelName'>;

/** What tells a project's labels apart: `Bug` and `bug` have the same key, so they are one label. */
export type LabelKey = Brand<string, 'LabelKey'>;

/** The longest label, in Unicode code points. */
export const maxLabelLength = 30;
export const maxLabelsPerTicket = 10;
export const maxLabelsPerProject = 100;

/** The label is blank, too long, not one line, only dots, or holds hidden characters. */
export type InvalidLabel = DomainError<'InvalidLabel'>;
/** The ticket or its project has as many labels as it may. */
export type LabelLimitReached = DomainError<'LabelLimitReached'>;

/**
 * Parses a label: one visible line, with every run of spaces made one. Only dots is refused, because
 * a label's name is part of a URL, where `..` means the folder above.
 */
export function parseLabelName(input: string): Result<LabelName, InvalidLabel> {
  const name = visibleLine(input, maxLabelLength)?.replace(/\p{Zs}+/gu, ' ');
  if (name === undefined || /^\.+$/.test(name)) {
    return err({
      code: 'InvalidLabel',
      message: `A label must be one line of 1 to ${String(maxLabelLength)} characters, without hidden characters, and not only dots.`,
    });
  }
  // Safe: the checks above are the definition of a valid label.
  return ok(name as LabelName);
}

/** What `name` is compared by. */
export function labelKey(name: LabelName): LabelKey {
  // Safe: this is the definition of a label's key.
  return withoutJoiners(name).toLowerCase().normalize('NFC') as LabelKey;
}

/** `labels` in the order they are shown, whatever language the machine is set to. */
export function sortedLabels(labels: readonly LabelName[]): readonly LabelName[] {
  const compared = labels.map((name) => ({ name, key: labelKey(name) }));
  return compared
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map(({ name }) => name);
}

/** A ticket's labels, and those of all its project's tickets. */
export interface LabelsInUse {
  readonly ticket: readonly LabelName[];
  readonly project: readonly LabelName[];
}

function findLabel(labels: readonly LabelName[], name: LabelName): LabelName | undefined {
  const key = labelKey(name);
  return labels.find((candidate) => labelKey(candidate) === key);
}

/**
 * Decides adding a label to a ticket: which name it gets, or undefined when the ticket has it. A label
 * the project uses already keeps its spelling. Anything else makes a new label.
 */
export function decideAddLabel(
  inUse: LabelsInUse,
  name: LabelName,
): Result<LabelName | undefined, LabelLimitReached> {
  if (findLabel(inUse.ticket, name) !== undefined) {
    return ok(undefined);
  }
  if (inUse.ticket.length >= maxLabelsPerTicket) {
    return err({
      code: 'LabelLimitReached',
      message: `A ticket has at most ${String(maxLabelsPerTicket)} labels.`,
    });
  }
  const known = findLabel(inUse.project, name);
  if (known === undefined && inUse.project.length >= maxLabelsPerProject) {
    return err({
      code: 'LabelLimitReached',
      message: `A project has at most ${String(maxLabelsPerProject)} labels. One that no ticket uses is gone by itself.`,
    });
  }
  return ok(known ?? name);
}

/** Decides the labels of a new ticket, each named once however often it was written. */
export function decideNewLabels(
  project: readonly LabelName[],
  names: readonly LabelName[],
): Result<readonly LabelName[], LabelLimitReached> {
  let inUse: LabelsInUse = { ticket: [], project };
  for (const name of names) {
    const added = decideAddLabel(inUse, name);
    if (!added.ok) {
      return added;
    }
    if (added.value !== undefined) {
      const isNew = findLabel(inUse.project, added.value) === undefined;
      inUse = {
        ticket: [...inUse.ticket, added.value],
        project: isNew ? [...inUse.project, added.value] : inUse.project,
      };
    }
  }
  return ok(sortedLabels(inUse.ticket));
}

/** Decides removing a label: the one the ticket has under that name, or undefined if it has none. */
export function decideRemoveLabel(
  ticket: readonly LabelName[],
  name: LabelName,
): LabelName | undefined {
  return findLabel(ticket, name);
}
