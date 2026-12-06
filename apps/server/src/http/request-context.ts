import type { DomainError, OrgId, Principal, Result } from '@crewboard/kernel';
import type { FastifyRequest } from 'fastify';

/** Who a request acts as, and for which organization. */
export interface RequestContext {
  readonly orgId: OrgId;
  readonly principal: Principal;
}

/** A request that does not establish who sent it. */
export type Unauthenticated = DomainError<'Unauthenticated'>;

/**
 * Establishes the context of a request from its credentials. Sign-in (issue #13) provides the
 * real one; until then only tests supply it. Rejects only on an infrastructure fault, or when
 * `signal` aborts.
 */
export type RequestContextOf = (
  request: FastifyRequest,
  signal: AbortSignal,
) => Promise<Result<RequestContext, Unauthenticated>>;
