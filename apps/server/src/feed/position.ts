import { err, ok, type DomainError, type Result } from '@crewboard/kernel';

/** Where a live feed starts: after a known event, or after the organization's latest one. */
export type FeedStart =
  { readonly kind: 'after'; readonly seq: number } | { readonly kind: 'latest' };

/** `Last-Event-ID` or `after` is not an event's sequence number. */
export type InvalidFeedPosition = DomainError<'InvalidFeedPosition'>;

// Digits only, with no sign, fraction or leading zero, and at most 16 of them, so every accepted
// value is a safe integer once range-checked.
const seqPattern = /^(?:0|[1-9][0-9]{0,15})$/;

/**
 * Where a stream starts (ADR 0023). `Last-Event-ID`, which a browser sends when it reconnects,
 * wins over `after`, which a client passes on its first connection, because the browser keeps
 * the same URL, and with it the old `after`, for every reconnect.
 */
export function feedStart(input: {
  readonly lastEventId: string | undefined;
  readonly after: string | undefined;
}): Result<FeedStart, InvalidFeedPosition> {
  const given =
    input.lastEventId !== undefined
      ? { name: 'Last-Event-ID', value: input.lastEventId }
      : input.after !== undefined
        ? { name: 'after', value: input.after }
        : undefined;
  if (given === undefined) {
    return ok({ kind: 'latest' });
  }
  const seq = Number(given.value);
  if (!seqPattern.test(given.value) || !Number.isSafeInteger(seq)) {
    return err({
      code: 'InvalidFeedPosition',
      message: `${given.name} must be an event's sequence number: a whole number, 0 or more.`,
    });
  }
  return ok({ kind: 'after', seq });
}
