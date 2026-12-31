// The board's filter by label, which lives in the URL so that a link shows the same board
// (ADR 0058): `?label=bug&label=api` shows the tickets that have both.
import type { Ticket } from './api.ts';
import { sameLabelAs } from './ticket-labels.ts';

/** More than a ticket can have, so nothing would match. */
const maxChosen = 10;

/** The labels a URL's search names, each once; undefined when it names none. */
export function labelsInSearch(value: unknown): string[] | undefined {
  const given: readonly unknown[] = Array.isArray(value) ? value : [value];
  const labels: string[] = [];
  for (const label of given) {
    const name = typeof label === 'string' ? label.trim() : '';
    if (name !== '' && !labels.some(sameLabelAs(name)) && labels.length < maxChosen) {
      labels.push(name);
    }
  }
  return labels.length === 0 ? undefined : labels;
}

/** The labels chosen after `label` is switched on or off. */
export function toggledLabel(chosen: readonly string[], label: string): string[] | undefined {
  const isSame = sameLabelAs(label);
  return labelsInSearch(
    chosen.some(isSame) ? chosen.filter((other) => !isSame(other)) : [...chosen, label],
  );
}

/** Whether a ticket has every chosen label, so the board shows it. */
export function hasLabels(chosen: readonly string[]): (ticket: Pick<Ticket, 'labels'>) => boolean {
  const wanted = chosen.map(sameLabelAs);
  return (ticket) => wanted.every((isSame) => ticket.labels.some(isSame));
}

/** What the board says of the tickets its filter hides, so nobody takes them for missing. */
export function hiddenWords(hidden: number): string {
  if (hidden === 0) {
    return 'The filter hides no tickets.';
  }
  return hidden === 1 ? '1 ticket is hidden.' : `${String(hidden)} tickets are hidden.`;
}

/**
 * A URL's search as names and texts, a name given more than once as a list. The router's own reading
 * takes a text such as `1` or `true` for a number or a flag, and labels may be called that.
 */
export function parseSearch(search: string): Record<string, string | string[]> {
  const parsed = new Map<string, string | string[]>();
  for (const [name, value] of new URLSearchParams(search)) {
    const before = parsed.get(name);
    parsed.set(name, before === undefined ? value : [before, value].flat());
  }
  return Object.fromEntries(parsed);
}

/** The search `parseSearch` reads back, with its `?`, or nothing when it is empty. */
export function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(search)) {
    for (const item of Array.isArray(value) ? (value as unknown[]) : [value]) {
      if (typeof item === 'string') {
        params.append(name, item);
      }
    }
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}
