// An organization's invites (ADR 0060), for its admins: making, listing and revoking them. Opening a
// link and joining with it are in auth/invite-routes.ts, since whoever does is no member yet.
import {
  createInvite,
  listInvites,
  revokeInvite,
  type InviteReader,
  type InviteStore,
  type JoinGateway,
  type OpenInvite,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { inviteNotFound, maxOpenInvites } from '@crewboard/domain';
import { err, InviteId, map, type Clock, type IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { readInviteTokenHash } from '../auth/invite-tokens.ts';
import {
  pathRouteOrganizationHeader,
  resultResponse,
  writeRoute,
  type WriteDeps,
} from '../http/idempotency.ts';
import { problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { eventSeqHeader } from './projects.ts';

/** What the invite routes need from the composition root. */
export interface InviteDeps {
  readonly reader: InviteReader;
  /** Invites inside a write route's transaction, which also records its idempotency key. */
  readonly storeIn: (transaction: OrgTransaction) => InviteStore;
  /** For opening a link and joining, before an organization is known. */
  readonly gateway: JoinGateway;
}

export interface InviteRouteDeps extends Omit<InviteDeps, 'gateway'> {
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  /** The W3C trace ID of the current request, recorded on the event. */
  readonly traceId: () => string;
}

const tags = ['invites'];
const notAnAdmin =
  'NotAMember: the caller is not a member of the organization. AdminRequired: they are, but not an admin';

const inviteSchema = z.object({
  id: z.string(),
  created_by: z.string().describe('The user ID of the admin who made it.'),
  created_at: z.string().describe('UTC, ISO 8601.'),
  expires_at: z.string().describe('UTC, ISO 8601. From then on nobody can join with it.'),
});

function inviteBody(invite: OpenInvite): z.output<typeof inviteSchema> {
  return {
    id: invite.id,
    created_by: invite.createdBy,
    created_at: new Date(invite.createdAtEpochMs).toISOString(),
    expires_at: new Date(invite.expiresAtEpochMs).toISOString(),
  };
}

/** Registers making, listing and revoking an organization's invites. */
export function registerInviteRoutes(app: FastifyInstance, deps: InviteRouteDeps): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/invites',
    {
      schema: {
        summary: 'Lists the organization’s open invites',
        description: `For admins. Invites that were used, revoked or have expired are left out. There are at most ${String(maxOpenInvites)}, so they come in one answer. No link can be made from it: the server never had the links’ tokens.`,
        tags,
        params: z.object({ org_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: z.object({
            items: z.array(inviteSchema).describe('The first to expire comes first.'),
          }),
          400: problemResponse('The path names no organization'),
          401: problemResponse('The request does not say who sent it'),
          403: problemResponse(notAnAdmin),
        },
      },
    },
    async (request, reply) => {
      const signal = requestSignalOf(request);
      const context = await deps.writeDeps.requestContextOf(request, signal, 'path');
      if (!context.ok) {
        return sendProblem(
          reply,
          serverProblem(request, context.error.code, context.error.message),
        );
      }
      if (context.value.role !== 'admin') {
        return sendProblem(
          reply,
          serverProblem(request, 'AdminRequired', 'Only an organization admin may see invites.'),
        );
      }
      const items = await listInvites(deps, context.value.orgId, signal);
      return { items: items.map(inviteBody) };
    },
  );

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/invites',
    organization: 'path',
    adminOnly: true,
    summary: 'Makes an invite, with which one person can join as a member',
    description:
      'For admins. The client makes 32 random bytes, the link’s token, and sends only their SHA-256 hash, so the server never holds a link that works. It cannot tell whether they were random: a client must take them from a cryptographic source. The invite lasts 7 days. Crewboard-Event-Seq holds the seq of the invite.created event.',
    tags,
    params: z.object({ org_id: z.string() }),
    body: z.object({
      token_hash: z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/, 'Expected 32 bytes in base64url, without padding.')
        .describe('The SHA-256 hash of the token’s 32 bytes, in base64url without padding.'),
    }),
    response: { 201: inviteSchema },
    problems: {
      403: `${notAnAdmin}. Or the Origin is not allowed`,
      409: 'TooManyInvites: the organization has as many open invites as it may. InviteTokenTaken: an invite has this hash already. Or a request with the same Idempotency-Key is still being processed',
    },
    handler: async ({ request, body, context, transaction }) => {
      const tokenHash = readInviteTokenHash(body.token_hash);
      if (tokenHash === undefined) {
        throw new Error('The body schema let through what is no hash.');
      }
      const created = await createInvite(
        { ...deps, store: deps.storeIn(transaction) },
        {
          orgId: context.orgId,
          createdBy: signedInUserOf(context),
          tokenHash,
          traceId: deps.traceId(),
        },
      );
      return resultResponse(
        request,
        map(created, ({ invite }) => inviteBody(invite)),
        {
          status: 201,
          ...(created.ok ? { headers: { [eventSeqHeader]: String(created.value.eventSeq) } } : {}),
        },
      );
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'DELETE',
    url: '/v1/orgs/:org_id/invites/:invite_id',
    organization: 'path',
    adminOnly: true,
    summary: 'Revokes an open invite, so that nobody can join with it',
    description:
      'For admins, whoever made it. Crewboard-Event-Seq holds the seq of the invite.revoked event.',
    tags,
    params: z.object({ org_id: z.string(), invite_id: z.string() }),
    response: { 204: z.null().describe('Nobody can join with it any more.') },
    problems: {
      403: `${notAnAdmin}. Or the Origin is not allowed`,
      404: 'InviteNotFound: the organization has no such open invite. It may have been used, revoked or have expired',
    },
    handler: async ({ request, params, context, transaction }) => {
      const inviteId = InviteId.parse(params.invite_id);
      const revoked = inviteId.ok
        ? await revokeInvite(
            { ...deps, store: deps.storeIn(transaction) },
            {
              orgId: context.orgId,
              inviteId: inviteId.value,
              revokedBy: signedInUserOf(context),
              traceId: deps.traceId(),
            },
          )
        : err(inviteNotFound);
      return revoked.ok
        ? { status: 204, headers: { [eventSeqHeader]: String(revoked.value.eventSeq) } }
        : resultResponse(request, revoked, { status: 204 });
    },
  });
}
