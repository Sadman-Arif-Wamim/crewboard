import type { RunCapability } from '@crewboard/domain';
import type { DomainError, Result } from '@crewboard/kernel';

/** The token is not one the server signed, or does not hold a run's capability (HTTP 401). */
export type InvalidCapability = DomainError<'InvalidCapability'>;

/**
 * Turns a run's capability into a signed token and back (ADR 0011). A token is a secret: it is
 * never stored, logged or recorded in a span.
 */
export interface CapabilityTokens {
  sign(capability: RunCapability): Promise<string>;
  /**
   * The capability of a token the server signed, unless it was changed. One that has expired is
   * still answered: the policy refuses it, so that the refusal is recorded against its run.
   */
  verify(token: string): Promise<Result<RunCapability, InvalidCapability>>;
}
