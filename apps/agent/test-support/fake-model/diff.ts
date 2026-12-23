/** How many lines of each side a difference shows. */
const maxShownLines = 8;

/**
 * What differs between two JSON values, short enough to read in a log: the lines between their
 * common beginning and end, with the line before them. Undefined if nothing does.
 */
export function shortDiff(expected: unknown, got: unknown): string | undefined {
  const [before, after] = [expected, got].map((value) =>
    JSON.stringify(sorted(value), null, 1).split('\n'),
  ) as [string[], string[]];
  let start = 0;
  while (start < before.length && before[start] === after[start]) {
    start += 1;
  }
  if (start === before.length && start === after.length) {
    return undefined;
  }
  let end = 0;
  const shorter = Math.min(before.length, after.length) - start;
  while (end < shorter && before.at(-1 - end) === after.at(-1 - end)) {
    end += 1;
  }
  const side = (sign: string, lines: readonly string[]) => {
    const changed = lines.slice(start, lines.length - end);
    const more = changed.length - maxShownLines;
    return [
      ...changed.slice(0, maxShownLines).map((line) => `${sign}${line}`),
      ...(more > 0 ? [`${sign} … and ${String(more)} more lines`] : []),
    ];
  };
  return [
    'it differs (- recorded, + received):',
    ...(start === 0 ? [] : [` ${before[start - 1] ?? ''}`]),
    ...side('-', before),
    ...side('+', after),
  ].join('\n');
}

/** The value with every object's keys in order: a server does not see their order either. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, item]) => [name, sorted(item)]),
    );
  }
  return value;
}
