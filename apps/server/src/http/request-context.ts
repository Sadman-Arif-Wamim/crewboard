import type { DomainError, OrgId, Principal, Result } from '@crewboard/kernel';
import type { FastifyRequest } from 'fastify';

/** Who a request acts as, and for which organization. */
export interface RequestContext {
  readonly orgId: OrgId;
  readonly principal: Principal;
}

/** A request that does not establish who sent it. */
export type Unauthenticated = DomainError<'Unauthenticated'>;

/** The request does not select an organization with a valid `Crewboard-Org-Id` header. */
export type OrganizationRequired = DomainError<'OrganizationRequired'>;

/** The caller is not a member of the organization the request selected. */
export type NotAMember = DomainError<'NotAMember'>;

export type RequestContextFailure = Unauthenticated | OrganizationRequired | NotAMember;

/**
 * Establishes the context of a request from its credentials: the signed-in person, from the
 * session cookie, and the organization the `Crewboard-Org-Id` header selects, which they must
 * belong to (auth/session-context.ts). Rejects only on an infrastructure fault, or when `signal`
 * aborts.
 */
export type RequestContextOf = (
  request: FastifyRequest,
  signal: AbortSignal,
) => Promise<Result<RequestContext, RequestContextFailure>>;
