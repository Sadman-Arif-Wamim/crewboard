// The ETag of what people edit: its revision, in quotes (ADR 0043).

export function revisionTag(revision: number): string {
  return `"${String(revision)}"`;
}

/**
 * The revision an `If-Match` names. For one that is not a revision's `ETag` it is -1, which nothing has,
 * so the edit is refused as out of date.
 */
export function expectedRevisionOf(ifMatch: string): number {
  const digits = /^"(\d{1,9})"$/.exec(ifMatch.trim())?.[1];
  return digits === undefined ? -1 : Number(digits);
}
