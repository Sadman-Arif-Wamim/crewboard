declare const brand: unique symbol;

/**
 * A `T` that only a parser for `Name` can produce. Two brands over the same `T` are not
 * assignable to each other, so a `TicketId` can never be passed where a `RunId` is expected.
 */
export type Brand<T, Name extends string> = T & { readonly [brand]: Name };
