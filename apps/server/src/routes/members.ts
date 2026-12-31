// An organization's members (ADR 0059): everyone in it reads who they are, admins change them, and
// anyone may leave.
import {
  changeMemberRole,
  defaultPageSize,
  listFormerMembers,
  listMembers,
  maxPageSize,
  removeMember,
  type FormerMember,
  type MemberReader,
  type MemberStore,
  type OrganizationMember,
  type PageOf,
  type PeopleInput,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { memberNotFound } from '@crewboard/domain';
import { err, map, ok, UserId, type Clock } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  pathRouteOrganizationHeader,
  resultResponse,
  writeRoute,
  type WriteDeps,
} from '../http/idempotency.ts';
import { problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { idCursor, parseIdCursor } from './id-cursor.ts';
import { eventSeqHeader } from './projects.ts';

/** What the member routes need from the composition root. */
export interface MemberDeps {
  readonly reader: MemberReader;
  /** Members inside a write route's transaction, which also records its idempotency key. */
  readonly storeIn: (transaction: OrgTransaction) => MemberStore;
}

export interface MemberRouteDeps extends MemberDeps {
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly tracer: Tracer;
  /** The W3C trace ID of the current request, recorded on the event. */
  readonly traceId: () => string;
}

const tags = ['members'];
const orgParams = z.object({ org_id: z.string() });
const memberParams = z.object({
  org_id: z.string(),
  user_id: z.string().describe('The member the change is about.'),
});

const role = z
  .enum(['admin', 'member'])
  .describe('What they may do. Admins also manage runners, engines and members.');
const personName = z.string().describe('Untrusted: shown only as text. Not unique.');

const memberSchema = z.object({
  id: z.string(),
  display_name: personName,
  role,
  joined_at: z.string().describe('UTC, ISO 8601.'),
});

const formerMemberSchema = z.object({
  id: z.string(),
  display_name: personName.describe('The name they had when they left. Shown only as text.'),
  left_at: z.string().describe('UTC, ISO 8601.'),
});

function memberBody(member: OrganizationMember): z.output<typeof memberSchema> {
  return {
    id: member.id,
    display_name: member.displayName,
    role: member.role,
    joined_at: new Date(member.joinedAtEpochMs).toISOString(),
  };
}

function formerMemberBody(person: FormerMember): z.output<typeof formerMemberSchema> {
  return {
    id: person.id,
    display_name: person.displayName,
    left_at: new Date(person.leftAtEpochMs).toISOString(),
  };
}

/** Registers a list of people, a page at a time, for the organization's members. */
function registerPeopleList<Someone extends { readonly id: UserId }>(
  app: FastifyInstance,
  deps: MemberRouteDeps,
  list: {
    readonly url: string;
    readonly summary: string;
    readonly description: string;
    readonly item: z.ZodType;
    readonly body: (someone: Someone) => unknown;
    readonly read: (input: PeopleInput, signal: AbortSignal) => Promise<PageOf<Someone, UserId>>;
  },
): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    list.url,
    {
      schema: {
        summary: list.summary,
        description: list.description,
        tags,
        params: orgParams,
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(maxPageSize).default(defaultPageSize),
          cursor: z
            .string()
            .max(200)
            .optional()
            .describe(
              'The next_cursor of the previous page, unchanged. Leave it out for the first.',
            ),
        }),
        response: {
          200: z.object({
            items: z.array(list.item).describe('In the order of their IDs.'),
            next_cursor: z.string().nullable(),
          }),
          400: problemResponse('The limit or the cursor is invalid'),
          401: problemResponse('The request does not say who sent it'),
          403: problemResponse('The caller is not a member of the organization'),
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
      const { cursor, limit } = request.query;
      const afterId = cursor === undefined ? ok(undefined) : parseIdCursor(UserId, cursor);
      if (!afterId.ok) {
        return sendProblem(reply, serverProblem(request, 'InvalidCursor', afterId.error.message));
      }
      const page = await list.read(
        { orgId: context.value.orgId, afterId: afterId.value, limit },
        signal,
      );
      return {
        items: page.items.map(list.body),
        next_cursor: page.nextAfterId === undefined ? null : idCursor(page.nextAfterId),
      };
    },
  );
}

/** Registers listing an organization's members, changing their roles, and removing them. */
export function registerMemberRoutes(app: FastifyInstance, deps: MemberRouteDeps): void {
  const readDeps = { reader: deps.reader, tracer: deps.tracer };

  registerPeopleList<OrganizationMember>(app, deps, {
    url: '/v1/orgs/:org_id/members',
    summary: 'Lists the organization’s members, a page at a time',
    description: 'Every member may read it: names, roles, and when each joined.',
    item: memberSchema,
    body: memberBody,
    read: (input, signal) => listMembers(readDeps, input, signal),
  });
  registerPeopleList<FormerMember>(app, deps, {
    url: '/v1/orgs/:org_id/former-members',
    summary: 'Lists the people who left the organization, a page at a time',
    description:
      'So that history, which holds IDs only, can still name them. Someone who joins again is listed as a member only.',
    item: formerMemberSchema,
    body: formerMemberBody,
    read: (input, signal) => listFormerMembers(readDeps, input, signal),
  });

  writeRoute(app, deps.writeDeps, {
    method: 'PUT',
    url: '/v1/orgs/:org_id/members/:user_id/role',
    organization: 'path',
    adminOnly: true,
    summary: 'Gives a member another role',
    description:
      'For admins, who may change their own role too while another admin remains. It counts from the member’s next request. The role they have already changes nothing and records no event. Crewboard-Event-Seq holds the seq of the member.role_changed event, or, when nothing changed, of the organization’s latest event.',
    tags,
    params: memberParams,
    body: z.object({ role }),
    response: { 200: memberSchema },
    problems: {
      403: 'NotAMember: the caller is not a member of the organization. AdminRequired: they are, but not an admin. Or the Origin is not allowed',
      404: 'MemberNotFound: the organization has no such member',
      409: 'LastAdmin: the organization would be left without an admin. Or a request with the same Idempotency-Key is still being processed',
    },
    handler: async ({ request, params: path, body, context, transaction }) => {
      const userId = UserId.parse(path.user_id);
      const changed = userId.ok
        ? await changeMemberRole(
            { clock: deps.clock, store: deps.storeIn(transaction), tracer: deps.tracer },
            {
              orgId: context.orgId,
              userId: userId.value,
              role: body.role,
              changedBy: signedInUserOf(context),
              traceId: deps.traceId(),
            },
          )
        : err(memberNotFound);
      return resultResponse(
        request,
        map(changed, ({ member }) => memberBody(member)),
        {
          status: 200,
          ...(changed.ok ? { headers: { [eventSeqHeader]: String(changed.value.eventSeq) } } : {}),
        },
      );
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'DELETE',
    url: '/v1/orgs/:org_id/members/:user_id',
    organization: 'path',
    summary: 'Removes a member, or leaves the organization',
    description:
      'An admin may remove anyone; a member only themselves, which is leaving. It counts from the person’s next request, and closes their live streams. Runners they approved stay paired, since runners belong to the organization. Crewboard-Event-Seq holds the seq of the member.removed event.',
    tags,
    params: memberParams,
    response: { 204: z.null().describe('They are no longer a member.') },
    problems: {
      403: 'NotAMember: the caller is not a member of the organization, which is also the answer to a retry by someone who has left. AdminRequired: only an admin may remove someone else. Or the Origin is not allowed',
      404: 'MemberNotFound: the organization has no such member',
      409: 'LastAdmin: the organization would be left without an admin. Or a request with the same Idempotency-Key is still being processed',
    },
    handler: async ({ request, params: path, context, transaction }) => {
      const userId = UserId.parse(path.user_id);
      const removed = userId.ok
        ? await removeMember(
            { clock: deps.clock, store: deps.storeIn(transaction), tracer: deps.tracer },
            {
              orgId: context.orgId,
              userId: userId.value,
              removedBy: signedInUserOf(context),
              traceId: deps.traceId(),
            },
          )
        : err(memberNotFound);
      return removed.ok
        ? { status: 204, headers: { [eventSeqHeader]: String(removed.value.eventSeq) } }
        : resultResponse(request, removed, { status: 204 });
    },
  });
}
