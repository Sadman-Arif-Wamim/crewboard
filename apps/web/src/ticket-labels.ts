import type { Refusal, Ticket } from './api.ts';

export const maxLabelLength = 30;

function keyOf(label: string): string {
  return label.toLowerCase().normalize('NFC');
}

/** Whether another label is the same one: the server makes labels that differ only in case one label. */
export function sameLabelAs(label: string): (other: string) => boolean {
  const key = keyOf(label);
  return (other) => keyOf(other) === key;
}

/** Every label the project's tickets have, in the order the server sorts them. */
export function projectLabels(tickets: readonly Pick<Ticket, 'labels'>[]): readonly string[] {
  const labels = new Set(tickets.flatMap((ticket) => ticket.labels));
  return [...labels].toSorted((left, right) => {
    const [a, b] = [keyOf(left), keyOf(right)];
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** Why a label cannot be added, in words; undefined when it can. */
export function checkLabel(label: string): string | undefined {
  if (label === '') {
    return 'Type a label first.';
  }
  // Its name goes into a URL, where a browser reads `..` as the folder above.
  if (/^\.+$/.test(label)) {
    return 'A label needs more than dots.';
  }
  return Array.from(label).length > maxLabelLength
    ? `Keep a label to ${String(maxLabelLength)} characters.`
    : undefined;
}

/** Why the server refused to change a label, in words. */
export function refusalOfLabel(refusal: Refusal): string {
  switch (refusal.code) {
    case 'InvalidLabel':
    case 'LabelLimitReached':
      return refusal.detail ?? 'That label can’t be added.';
    case 'TicketNotFound':
    case 'ProjectNotFound':
      return 'This ticket no longer exists.';
    case undefined:
    default:
      return 'The label wasn’t changed. Try again.';
  }
}
