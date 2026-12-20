import {
  assertNever,
  type DomainError,
  type OrgId,
  type Principal,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { MembershipRole } from '@crewboard/domain';
import type { FastifyRequest } from 'fastify';

/** Who a request acts as, and for which organization. */
export interface RequestContext {
  readonly orgId: OrgId;
  readonly principal: Principal;
}

/** A signed-in person's request, with their role in the organization. */
export interface MemberContext extends RequestContext {
  readonly role: MembershipRole;
}

/** A request that does not establish who sent it. */
export type Unauthenticated = DomainError<'Unauthenticated'>;

/** The request does not select an organization with a valid `Crewboard-Org-Id` header. */
export type OrganizationRequired = DomainError<'OrganizationRequired'>;

/** The caller is not a member of the organization the request selected. */
export type NotAMember = DomainError<'NotAMember'>;

/** The `Crewboard-Org-Id` header names another organization than the path does. */
export type OrganizationMismatch = DomainError<'OrganizationMismatch'>;

export type RequestContextFailure =
  Unauthenticated | OrganizationRequired | NotAMember | OrganizationMismatch;

/**
 * Where a route finds the organization it acts for. Routes under `/v1/orgs/{org_id}/` take it
 * from the path; the others from the `Crewboard-Org-Id` header (ADR 0020).
 */
export type OrganizationSource = 'header' | 'path';

/** The person a request acts for, on routes that only signed-in people reach, never agents. */
export function signedInUserOf(context: RequestContext): UserId {
  switch (context.principal.kind) {
    case 'user':
      return context.principal.userId;
    case 'agent':
    case 'runner':
      throw new Error(`An ${context.principal.kind} reached a route for signed-in people.`);
    default:
      return assertNever(context.principal);
  }
}

/**
 * Establishes the context of a request from its credentials: the signed-in person, from the
 * session cookie, and the organization `source` selects, which they must belong to
 * (auth/session-context.ts). Rejects only on an infrastructure fault, or when `signal` aborts.
 */
export type RequestContextOf = (
  request: FastifyRequest,
  signal: AbortSignal,
  source: OrganizationSource,
) => Promise<Result<MemberContext, RequestContextFailure>>;
