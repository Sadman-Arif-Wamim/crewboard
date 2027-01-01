// Opening an invite's link and joining with it (ADR 0060). Whoever does is no member yet, and may have
// no account. The link's token comes in the body, never in a URL, and is hashed before anything else.
import {
  acceptInvite,
  completeInvitedSignUp,
  lookUpInvite,
  type JoinGateway,
  type SignUpDeps,
} from '@crewboard/app';
import { inviteNotUsable } from '@crewboard/domain';
import { ChallengeId } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ClientIpOf } from '../http/client-ip.ts';
import { domainProblem, sendProblem } from '../http/problems.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { setSessionCookie } from './cookies.ts';
import { hashInviteToken } from './invite-tokens.ts';
import { personRoute } from './person-route.ts';
import { preAuthRoute } from './pre-auth-route.ts';
import {
  challengeIdSchema,
  membershipBody,
  membershipSchema,
  personBody,
  personSchema,
  registrationResponseSchema,
} from './schemas.ts';
import type { SessionResolvers } from './session-context.ts';
import { decodeCredentialId, type ParsedRegistration } from './webauthn.ts';

export interface InviteLinkDeps {
  readonly accounts: SignUpDeps<ParsedRegistration>;
  readonly gateway: JoinGateway;
  readonly sessionOf: SessionResolvers['sessionOf'];
  readonly traceId: () => string;
  readonly clientIpOf: ClientIpOf;
  /** Counts opening links and joining with them, by client address. */
  readonly inviteLimiter: RateLimiter;
  /** Counts sign-up and sign-in requests, a sign-up with a link among them. */
  readonly ceremonyLimiter: RateLimiter;
}

const tags = ['invites'];
const notUsable =
  'InviteNotUsable: the link is wrong, used, revoked or expired. The answer is the same for all, and says nothing about an organization';
/** Anything short is let in, so that what is no token gets the same answer as a link that ended. */
const tokenSchema = z
  .string()
  .max(200)
  .describe('What comes after # in the link. A secret: never put it in a URL that is requested.');

/** Registers opening a link, and joining with it as somebody signed in or as somebody new. */
export function registerInviteLinkRoutes(app: FastifyInstance, deps: InviteLinkDeps): void {
  const { accounts, gateway, clientIpOf } = deps;
  const joinDeps = { clock: accounts.clock, tracer: accounts.tracer, gateway };
  const limit = { limiter: deps.inviteLimiter, clientIpOf };

  preAuthRoute(app, {
    route: 'POST /v1/invite/lookup',
    limit,
    summary: 'Says which organization an invite’s link is for and who made it',
    description: 'Changes nothing, so a link can be opened as often as one likes.',
    tags,
    body: z.object({ token: tokenSchema }),
    response: {
      200: z.object({
        organization: z.object({
          id: z.string(),
          name: z.string().describe('Untrusted: shown only as text.'),
        }),
        invited_by: z.object({
          display_name: z.string().describe('Untrusted: shown only as text. Not unique.'),
        }),
        expires_at: z.string().describe('UTC, ISO 8601.'),
      }),
    },
    problems: { 404: notUsable },
    handler: async ({ request, reply, body }) => {
      reply.header('cache-control', 'no-store');
      const tokenHash = hashInviteToken(body.token);
      if (tokenHash === undefined) {
        return sendProblem(reply, domainProblem(request, inviteNotUsable));
      }
      const found = await lookUpInvite(joinDeps, tokenHash, requestSignalOf(request));
      if (!found.ok) {
        return sendProblem(reply, domainProblem(request, found.error));
      }
      const { organization, invitedBy, invite } = found.value;
      return reply.code(200).send({
        organization: { id: organization.id, name: organization.name },
        invited_by: { display_name: invitedBy },
        expires_at: new Date(invite.expiresAtEpochMs).toISOString(),
      });
    },
  });

  personRoute(app, deps.sessionOf, {
    route: 'POST /v1/invite/accept',
    limit,
    summary: 'Joins the organization of an invite’s link, as the signed-in person',
    description:
      'Uses the link up and makes the person a member. Someone who is a member already stays as they are, and the link stays unused. So sending it again, after an answer that was lost, does nothing more.',
    tags,
    body: z.object({ token: tokenSchema }),
    response: {
      200: z.object({
        organization: membershipSchema,
        already_member: z
          .boolean()
          .describe('True if they were a member before this request, which then changed nothing.'),
      }),
    },
    problems: { 404: notUsable },
    handler: async ({ request, reply, session, body }) => {
      const tokenHash = hashInviteToken(body.token);
      if (tokenHash === undefined) {
        return sendProblem(reply, domainProblem(request, inviteNotUsable));
      }
      const joined = await acceptInvite(
        joinDeps,
        { tokenHash, userId: session.userId, traceId: deps.traceId() },
        requestSignalOf(request),
      );
      if (!joined.ok) {
        return sendProblem(reply, domainProblem(request, joined.error));
      }
      return reply.code(200).send({
        organization: membershipBody(joined.value.organization),
        already_member: joined.value.wasMember,
      });
    },
  });

  preAuthRoute(app, {
    route: 'POST /v1/auth/sign-up/invite',
    limit: { limiter: deps.ceremonyLimiter, clientIpOf },
    summary: 'Completes a sign-up with an invite’s link: creates the person as a member, signed in',
    description:
      'Takes a challenge from POST /v1/auth/sign-up/options, as every sign-up does. The person gets no organization of their own. If it fails, no account is made and the link stays unused.',
    tags,
    body: z.object({
      challenge_id: challengeIdSchema,
      credential: registrationResponseSchema,
      token: tokenSchema,
    }),
    response: { 201: z.object({ user: personSchema, organization: membershipSchema }) },
    problems: {
      400: 'The challenge is invalid, expired or used, or the passkey did not verify',
      404: notUsable,
      409: 'The passkey is already registered: sign in with it instead',
    },
    handler: async ({ request, reply, body }) => {
      const challengeId = ChallengeId.parse(body.challenge_id);
      if (!challengeId.ok) {
        return sendProblem(reply, domainProblem(request, challengeId.error));
      }
      const tokenHash = hashInviteToken(body.token);
      if (tokenHash === undefined) {
        return sendProblem(reply, domainProblem(request, inviteNotUsable));
      }
      const signedUp = await completeInvitedSignUp(
        { ...accounts, gateway },
        {
          challengeId: challengeId.value,
          registration: {
            credentialId: decodeCredentialId(body.credential.rawId),
            response: body.credential,
          },
          ...{ tokenHash, traceId: deps.traceId() },
        },
        requestSignalOf(request),
      );
      if (!signedUp.ok) {
        return sendProblem(reply, domainProblem(request, signedUp.error));
      }
      setSessionCookie(reply, signedUp.value.started, accounts.clock.nowEpochMs());
      return reply.code(201).send({
        user: personBody(signedUp.value.person),
        organization: membershipBody(signedUp.value.organization),
      });
    },
  });
}
