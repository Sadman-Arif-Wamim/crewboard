import { createHash } from 'node:crypto';
import { resolveMember, resolveSession, type SessionDeps } from '@crewboard/app';
import type { Session } from '@crewboard/domain';
import { OrgId, assertNever, err, ok, type Result } from '@crewboard/kernel';
import type { FastifyRequest } from 'fastify';
import type {
  OrganizationMismatch,
  OrganizationRequired,
  OrganizationSource,
  RequestContextOf,
  Unauthenticated,
} from '../http/request-context.ts';
import { takeOrThrow, type RateLimiter } from '../http/rate-limit.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { sessionTokenOf } from './cookies.ts';

/** The header that selects which of the signed-in person's organizations a request acts for. */
export const organizationHeader = 'crewboard-org-id';

const noSession: Unauthenticated = { code: 'Unauthenticated', message: 'Sign in to continue.' };

/** The `org_id` path parameter, as routed: a string, not yet checked. */
function pathOrgIdOf(request: FastifyRequest): unknown {
  const params: unknown = request.params;
  return typeof params === 'object' && params !== null && 'org_id' in params
    ? params.org_id
    : undefined;
}

/**
 * The organization a request selects. A path that names one also checks the header: a client
 * whose header names another organization has a bug, and acting for either could be wrong.
 */
export function selectedOrganization(
  request: FastifyRequest,
  source: OrganizationSource,
): Result<OrgId, OrganizationRequired | OrganizationMismatch> {
  const header = request.headers[organizationHeader];
  switch (source) {
    case 'header': {
      const orgId = OrgId.parse(header);
      return orgId.ok
        ? orgId
        : err({
            code: 'OrganizationRequired',
            message: 'Select an organization with the Crewboard-Org-Id header.',
          });
    }
    case 'path': {
      const orgId = OrgId.parse(pathOrgIdOf(request));
      if (!orgId.ok) {
        return err({
          code: 'OrganizationRequired',
          message: 'The path must name an organization by its ID.',
        });
      }
      if (header !== undefined && header !== orgId.value) {
        return err({
          code: 'OrganizationMismatch',
          message:
            'The Crewboard-Org-Id header names another organization than the path. Send the same one, or leave the header out.',
        });
      }
      return orgId;
    }
    default:
      return assertNever(source);
  }
}

export interface SessionResolvers {
  /** The signed-in person's session, for requests that act for no organization. */
  readonly sessionOf: (request: FastifyRequest) => Promise<Result<Session, Unauthenticated>>;
  /** The signed-in person and the organization they selected, which they must belong to. */
  readonly requestContextOf: RequestContextOf;
}

/**
 * Counts a request against its session. Call it only once the token is known to sign someone in,
 * so made-up cookies take no room in the limiter. Throws `RateLimited`.
 */
export function countSessionRequest(limiter: RateLimiter, token: Uint8Array): void {
  takeOrThrow(limiter, createHash('sha256').update(token).digest('base64url'));
}

/** Establishes who sent a request from its session cookie and `Crewboard-Org-Id` header. */
export function createSessionResolvers(deps: SessionDeps, limiter: RateLimiter): SessionResolvers {
  return {
    sessionOf: async (request) => {
      const token = sessionTokenOf(request);
      if (token === undefined) {
        return err(noSession);
      }
      const session = await resolveSession(deps, token, requestSignalOf(request));
      if (session.ok) {
        countSessionRequest(limiter, token);
      }
      return session;
    },
    requestContextOf: async (request, signal, source) => {
      const token = sessionTokenOf(request);
      if (token === undefined) {
        return err(noSession);
      }
      const orgId = selectedOrganization(request, source);
      if (!orgId.ok) {
        return orgId;
      }
      const member = await resolveMember(deps, { token, orgId: orgId.value }, signal);
      // A session refused only for its organization is still a signed-in one.
      if (member.ok || member.error.code === 'NotAMember') {
        countSessionRequest(limiter, token);
      }
      if (!member.ok) {
        return member;
      }
      return ok({
        orgId: orgId.value,
        principal: { kind: 'user', userId: member.value.session.userId },
        role: member.value.role,
      });
    },
  };
}
