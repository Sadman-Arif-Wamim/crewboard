// Reads the outbox dispatcher's lag for the `crewboard.outbox.lag_seconds` gauge (ADR 0021).

export interface OutboxLagDeps {
  /** How long the oldest undelivered event has waited, in seconds, by the database's clock. */
  readonly lagSeconds: (signal: AbortSignal) => Promise<number>;
  readonly log: { warn(details: Record<string, unknown>, message: string): void };
}

/** How long one reading may take, so a slow database cannot hold a scrape open. */
const readTimeoutMs = 2_000;

/**
 * Returns the gauge's reader. A failed reading is logged once and left out of that scrape, so
 * the gauge goes missing rather than reporting a value nobody measured.
 */
export function outboxLagReader(deps: OutboxLagDeps): () => Promise<number | undefined> {
  return async () => {
    try {
      // The database measures from its own clock, so this is never negative; the floor is a guard.
      return Math.max(0, await deps.lagSeconds(AbortSignal.timeout(readTimeoutMs)));
    } catch (error) {
      deps.log.warn({ err: error }, 'could not read the outbox lag; leaving it out of this scrape');
      return undefined;
    }
  };
}
