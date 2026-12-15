// Keyset pagination, shared by every list (ADR 0024).

/** The page length when a request names none. */
export const defaultPageSize = 50;
/** The longest page one request may ask for. */
export const maxPageSize = 100;

/**
 * Refuses a page size outside 1 to `maxPageSize`. Routes parse `limit` first, so one reaching a
 * use case is a bug, not a business outcome.
 */
export function checkPageSize(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) {
    throw new RangeError(
      `Expected a page size from 1 to ${String(maxPageSize)}, got ${String(limit)}.`,
    );
  }
}

/** One page of a list, and where the next one starts. */
export interface PageOf<Item, Id> {
  readonly items: readonly Item[];
  /** The ID the next page starts after; absent on the last page. */
  readonly nextAfterId?: Id;
}

/**
 * Cuts a page from rows read with a limit of `limit + 1`, in ID order. If the extra row came
 * back, another page follows, so the last page never ends with a cursor to an empty one.
 */
export function pageOf<Item extends { readonly id: unknown }>(
  rows: readonly Item[],
  limit: number,
): PageOf<Item, Item['id']> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return rows.length > limit && last !== undefined ? { items, nextAfterId: last.id } : { items };
}
