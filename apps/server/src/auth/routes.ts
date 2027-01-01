import {
  beginAddPasskey,
  beginSignIn,
  beginSignUp,
  completeAddPasskey,
  completeSignIn,
  completeSignUp,
  describeMe,
  listPasskeys,
  removePasskey,
  signOut,
  type CoreDeps,
  type IdentityStore,
  type SignedInStore,
  type Tracer,
} from '@crewboard/app';
import type { IdempotentWrites, OrgTransaction } from '@crewboard/db';
import type { Passkey } from '@crewboard/domain';
import { ChallengeId, PasskeyId, map } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { WebAuthnConfig } from '../config.ts';
import type { ClientIpOf } from '../http/client-ip.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { resultResponse, writeRoute, type WriteDeps } from '../http/idempotency.ts';
import { domainProblem, problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import type { InviteDeps } from '../routes/invites.ts';
import type { MemberDeps } from '../routes/members.ts';
import { clearSessionCookie, setSessionCookie } from './cookies.ts';
import { registerInviteLinkRoutes } from './invite-routes.ts';
import { personRoute } from './person-route.ts';
import { preAuthRoute } from './pre-auth-route.ts';
import {
  authenticationResponseSchema,
  ceremonyOptionsSchema,
  challengeIdSchema,
  membershipBody,
  membershipSchema,
  passkeySchema,
  personBody,
  personSchema,
  registrationResponseSchema,
} from './schemas.ts';
import { createSessionResolvers } from './session-context.ts';
import { createWebAuthn, decodeCredentialId } from './webauthn.ts';

export interface AuthDeps extends CoreDeps {
  readonly webAuthn: WebAuthnConfig;
  readonly identityStore: IdentityStore;
  /** Identity storage inside a write route's transaction, which also records its idempotency key. */
  readonly signedInStoreIn: (transaction: OrgTransaction) => SignedInStore;
  /** Who is in each organization (routes/members.ts). */
  readonly members: MemberDeps;
  /** Invites to an organization (routes/invites.ts), and joining with one (auth/invite-routes.ts). */
  readonly invites: InviteDeps;
  readonly idempotentWrites: IdempotentWrites;
  /** The W3C trace ID of the current request, recorded on the events sign-up appends. */
  readonly traceId: () => string;
  /** Records each use case as an `app.<command>` span. */
  readonly tracer: Tracer;
  /** Counts sign-up and sign-in requests by client address. */
  readonly ceremonyLimiter: RateLimiter;
  /** Counts opening invite links and joining with them, by client address. */
  readonly inviteLimiter: RateLimiter;
  /** Counts each session's requests. */
  readonly sessionLimiter: RateLimiter;
}

const tags = ['auth'];

function passkeyBody(passkey: Passkey) {
  return {
    id: passkey.id,
    created_at: new Date(passkey.createdAtEpochMs).toISOString(),
    last_used_at:
      passkey.lastUsedAtEpochMs === null ? null : new Date(passkey.lastUsedAtEpochMs).toISOString(),
    transports: [...passkey.transports],
  };
}

/** Registers sign-up, sign-in, sign-out and the signed-in person's own endpoints. */
export function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthDeps,
  clientIpOf: ClientIpOf,
): WriteDeps {
  const limit = { limiter: deps.ceremonyLimiter, clientIpOf };
  const webAuthn = createWebAuthn(deps.webAuthn);
  const core = { clock: deps.clock, ids: deps.ids, random: deps.random, tracer: deps.tracer };
  const accounts = { ...core, store: deps.identityStore, verifier: webAuthn.verifier };
  const resolvers = createSessionResolvers(
    { clock: deps.clock, store: deps.identityStore, tracer: deps.tracer },
    deps.sessionLimiter,
  );
  const writeDeps: WriteDeps = {
    requestContextOf: resolvers.requestContextOf,
    idempotentWrites: deps.idempotentWrites,
  };

  preAuthRoute(app, {
    route: 'POST /v1/auth/sign-up/options',
    limit,
    summary: 'Starts a sign-up: returns options for creating the first passkey',
    tags,
    body: z.object({
      display_name: z.string().max(1_000).describe('How the person is shown to others.'),
    }),
    response: { 200: ceremonyOptionsSchema },
    problems: { 422: 'The display name is invalid' },
    handler: async ({ request, reply, body }) => {
      const begun = await beginSignUp(
        accounts,
        { displayName: body.display_name },
        requestSignalOf(request),
      );
      if (!begun.ok) {
        return sendProblem(reply, domainProblem(request, begun.error));
      }
      const publicKey = await webAuthn.creationOptions({ ...begun.value, existing: [] });
      return reply
        .code(200)
        .send({ challenge_id: begun.value.challenge.id, public_key: publicKey });
    },
  });

  preAuthRoute(app, {
    route: 'POST /v1/auth/sign-up',
    limit,
    summary:
      'Completes a sign-up: creates the person, their passkey and organization, and signs in',
    tags,
    body: z.object({
      challenge_id: challengeIdSchema,
      credential: registrationResponseSchema,
      organization_name: z
        .string()
        .max(1_000)
        .optional()
        .describe('The first organization’s name. Defaults to the display name.'),
    }),
    response: {
      201: z.object({ user: personSchema, organization: membershipSchema }),
    },
    problems: {
      400: 'The challenge is invalid, expired or used, or the passkey did not verify',
      409: 'The passkey is already registered: sign in with it instead',
      422: 'The organization name is invalid',
    },
    handler: async ({ request, reply, body }) => {
      const challengeId = ChallengeId.parse(body.challenge_id);
      if (!challengeId.ok) {
        return sendProblem(reply, domainProblem(request, challengeId.error));
      }
      const signedUp = await completeSignUp(
        accounts,
        {
          challengeId: challengeId.value,
          registration: {
            credentialId: decodeCredentialId(body.credential.rawId),
            response: body.credential,
          },
          ...(body.organization_name === undefined
            ? {}
            : { organizationName: body.organization_name }),
          traceId: deps.traceId(),
        },
        requestSignalOf(request),
      );
      if (!signedUp.ok) {
        return sendProblem(reply, domainProblem(request, signedUp.error));
      }
      setSessionCookie(reply, signedUp.value.started, deps.clock.nowEpochMs());
      return reply.code(201).send({
        user: personBody(signedUp.value.person),
        organization: membershipBody(signedUp.value.organization),
      });
    },
  });

  preAuthRoute(app, {
    route: 'POST /v1/auth/sign-in/options',
    limit,
    summary: 'Starts a sign-in: returns options for using any passkey for this site',
    tags,
    response: { 200: ceremonyOptionsSchema },
    handler: async ({ request, reply }) => {
      const challenge = await beginSignIn(accounts, requestSignalOf(request));
      const publicKey = await webAuthn.requestOptions(challenge);
      return reply.code(200).send({ challenge_id: challenge.id, public_key: publicKey });
    },
  });

  preAuthRoute(app, {
    route: 'POST /v1/auth/sign-in',
    limit,
    summary: 'Completes a sign-in with a passkey, starting a new session',
    tags,
    body: z.object({ challenge_id: challengeIdSchema, credential: authenticationResponseSchema }),
    response: { 200: z.object({ user: personSchema }) },
    problems: {
      400: 'The challenge is invalid, expired or used',
      401: 'Signing in with this passkey failed',
    },
    handler: async ({ request, reply, body }) => {
      const challengeId = ChallengeId.parse(body.challenge_id);
      if (!challengeId.ok) {
        return sendProblem(reply, domainProblem(request, challengeId.error));
      }
      const signedIn = await completeSignIn(
        accounts,
        {
          challengeId: challengeId.value,
          assertion: {
            credentialId: decodeCredentialId(body.credential.rawId),
            response: body.credential,
          },
        },
        requestSignalOf(request),
      );
      if (!signedIn.ok) {
        if (signedIn.error.code === 'SignInFailed') {
          request.log.info('a passkey sign-in failed');
        }
        return sendProblem(reply, domainProblem(request, signedIn.error));
      }
      setSessionCookie(reply, signedIn.value.started, deps.clock.nowEpochMs());
      return reply.code(200).send({ user: personBody(signedIn.value.person) });
    },
  });

  personRoute(app, resolvers.sessionOf, {
    route: 'POST /v1/auth/sign-out',
    summary: 'Signs out: revokes the session and clears its cookie',
    description:
      'Acts for no organization, so someone who belongs to none can sign out too. A second request finds nobody signed in and answers 401, which a client may take as signed out.',
    tags,
    response: { 204: z.null().describe('Signed out') },
    handler: async ({ request, reply, token }) => {
      await signOut(
        { clock: deps.clock, store: deps.identityStore, tracer: deps.tracer },
        token,
        requestSignalOf(request),
      );
      clearSessionCookie(reply);
      return reply.code(204).send();
    },
  });

  registerInviteLinkRoutes(app, {
    ...{ accounts, clientIpOf, gateway: deps.invites.gateway, sessionOf: resolvers.sessionOf },
    ...{ traceId: deps.traceId, inviteLimiter: deps.inviteLimiter },
    ceremonyLimiter: deps.ceremonyLimiter,
  });

  const routes = app.withTypeProvider<ZodTypeProvider>();

  routes.get(
    '/v1/me',
    {
      schema: {
        summary: 'The signed-in person and the organizations they belong to',
        tags,
        response: {
          200: z.object({ user: personSchema, organizations: z.array(membershipSchema) }),
          401: problemResponse('Nobody is signed in'),
        },
      },
    },
    async (request, reply) => {
      const session = await resolvers.sessionOf(request);
      if (!session.ok) {
        return sendProblem(reply, serverProblem(request, 'Unauthenticated', session.error.message));
      }
      const me = await describeMe(
        { store: deps.identityStore, tracer: deps.tracer },
        session.value,
        requestSignalOf(request),
      );
      return {
        user: personBody(me.person),
        organizations: me.organizations.map(membershipBody),
      };
    },
  );

  routes.get(
    '/v1/me/passkeys',
    {
      schema: {
        summary: 'The signed-in person’s passkeys',
        tags,
        response: {
          200: z.object({ passkeys: z.array(passkeySchema) }),
          401: problemResponse('Nobody is signed in'),
        },
      },
    },
    async (request, reply) => {
      const session = await resolvers.sessionOf(request);
      if (!session.ok) {
        return sendProblem(reply, serverProblem(request, 'Unauthenticated', session.error.message));
      }
      const passkeys = await listPasskeys(
        { store: deps.identityStore, tracer: deps.tracer },
        session.value.userId,
        requestSignalOf(request),
      );
      return { passkeys: passkeys.map(passkeyBody) };
    },
  );

  writeRoute(app, writeDeps, {
    method: 'POST',
    url: '/v1/me/passkeys/options',
    summary: 'Starts adding a passkey: returns options for creating it',
    tags,
    response: { 200: ceremonyOptionsSchema },
    handler: async ({ context, transaction }) => {
      const begun = await beginAddPasskey(
        { ...core, store: deps.signedInStoreIn(transaction) },
        signedInUserOf(context),
      );
      const publicKey = await webAuthn.creationOptions(begun);
      return { status: 200, body: { challenge_id: begun.challenge.id, public_key: publicKey } };
    },
  });

  writeRoute(app, writeDeps, {
    method: 'POST',
    url: '/v1/me/passkeys',
    summary: 'Completes adding a passkey for the signed-in person',
    tags,
    body: z.object({ challenge_id: challengeIdSchema, credential: registrationResponseSchema }),
    response: { 201: passkeySchema },
    problems: {
      409: 'The passkey is already registered',
    },
    handler: async ({ request, body, context, transaction }) => {
      const challengeId = ChallengeId.parse(body.challenge_id);
      if (!challengeId.ok) {
        return resultResponse(request, challengeId, { status: 201 });
      }
      const added = await completeAddPasskey(
        { ...core, store: deps.signedInStoreIn(transaction), verifier: webAuthn.verifier },
        {
          userId: signedInUserOf(context),
          challengeId: challengeId.value,
          registration: {
            credentialId: decodeCredentialId(body.credential.rawId),
            response: body.credential,
          },
        },
      );
      return resultResponse(request, map(added, passkeyBody), {
        status: 201,
        ...(added.ok ? { headers: { location: `/v1/me/passkeys/${added.value.id}` } } : {}),
      });
    },
  });

  writeRoute(app, writeDeps, {
    method: 'DELETE',
    url: '/v1/me/passkeys/:passkey_id',
    summary: 'Removes a passkey, unless it is the last, and ends the sessions it signed in',
    tags,
    params: z.object({ passkey_id: z.string() }),
    response: { 204: z.null().describe('Removed') },
    problems: {
      404: 'The signed-in person has no such passkey',
      409: 'It is their last passkey',
    },
    handler: async ({ request, params, context, transaction }) => {
      const passkeyId = PasskeyId.parse(params.passkey_id);
      if (!passkeyId.ok) {
        return resultResponse(request, passkeyId, { status: 204 });
      }
      const removed = await removePasskey(
        { clock: deps.clock, store: deps.signedInStoreIn(transaction), tracer: deps.tracer },
        { userId: signedInUserOf(context), passkeyId: passkeyId.value },
      );
      return removed.ok ? { status: 204 } : resultResponse(request, removed, { status: 204 });
    },
  });

  return writeDeps;
}
