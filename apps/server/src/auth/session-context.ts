import { resolveMember, resolveSession, type SessionDeps } from '@crewboard/app';
import type { Session } from '@crewboard/domain';
import { OrgId, err, ok, type Result } from '@crewboard/kernel';
import type { FastifyRequest } from 'fastify';
import type { RequestContextOf, Unauthenticated } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { sessionTokenOf } from './cookies.ts';

/** The header that selects which of the signed-in person's organizations a request acts for. */
export const organizationHeader = 'crewboard-org-id';

const noSession: Unauthenticated = { code: 'Unauthenticated', message: 'Sign in to continue.' };

export interface SessionResolvers {
  /** The signed-in person's session, for requests that act for no organization. */
  readonly sessionOf: (request: FastifyRequest) => Promise<Result<Session, Unauthenticated>>;
  /** The signed-in person and the organization they selected, which they must belong to. */
  readonly requestContextOf: RequestContextOf;
}

/** Establishes who sent a request from its session cookie and `Crewboard-Org-Id` header. */
export function createSessionResolvers(deps: SessionDeps): SessionResolvers {
  return {
    sessionOf: async (request) => {
      const token = sessionTokenOf(request);
      return token === undefined
        ? err(noSession)
        : resolveSession(deps, token, requestSignalOf(request));
    },
    requestContextOf: async (request, signal) => {
      const token = sessionTokenOf(request);
      if (token === undefined) {
        return err(noSession);
      }
      const orgId = OrgId.parse(request.headers[organizationHeader]);
      if (!orgId.ok) {
        return err({
          code: 'OrganizationRequired',
          message: 'Select an organization with the Crewboard-Org-Id header.',
        });
      }
      const member = await resolveMember(deps, { token, orgId: orgId.value }, signal);
      if (!member.ok) {
        return member;
      }
      return ok({
        orgId: orgId.value,
        principal: { kind: 'user', userId: member.value.session.userId },
      });
    },
  };
}
