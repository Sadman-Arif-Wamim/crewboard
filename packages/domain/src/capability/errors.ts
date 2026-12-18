import type { DomainError } from '@crewboard/kernel';

/** A capability lasts a whole number of milliseconds, within the limits. */
export type InvalidCapabilityLifetime = DomainError<'InvalidCapabilityLifetime'>;

/** The capability's time is up, by the server's clock (HTTP 401). */
export type CapabilityExpired = DomainError<'CapabilityExpired'>;

/** The capability does not allow this tool (HTTP 403). */
export type ToolNotAllowed = DomainError<'ToolNotAllowed'>;

/** The call reaches for another ticket or brief than the capability's own (HTTP 403). */
export type WrongTicket = DomainError<'WrongTicket'>;

/**
 * The lease the capability was minted for is no longer the job's: the job was claimed again,
 * given back or finished (HTTP 409).
 */
export type StaleCapability = DomainError<'StaleCapability'>;
