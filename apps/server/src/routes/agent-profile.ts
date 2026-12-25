import { readAgentProfile, updateAgentProfile, type Tracer } from '@crewboard/app';
import { maxEnginesPerRole, roleLimitsJson, type AgentProfile } from '@crewboard/domain';
import type { Clock } from '@crewboard/kernel';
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
import { eventSeqHeader } from './projects.ts';
import { roleLimitsOf, roleLimitsSchema } from './run-limits-body.ts';
import type { StageJobRouteConfig } from './stage-jobs.ts';

export interface AgentProfileRouteDeps {
  readonly agentProfiles: StageJobRouteConfig['agentProfiles'];
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly tracer: Tracer;
  readonly traceId: () => string;
}

const tags = ['agent profile'];
const url = '/v1/orgs/:org_id/agent-profile';
const params = z.object({ org_id: z.string() });

const roleEngines = (work: string) =>
  z
    .array(z.string())
    .describe(
      `The engines that may ${work}, by name, the preferred first: 1 to ${String(maxEnginesPerRole)}, each once.`,
    );

const roles = z.object({
  planner: roleEngines('plan a brief'),
  builder: roleEngines('build a ticket'),
  qa: roleEngines('check a build'),
});

const profileSchema = roles.extend({
  revision: z
    .number()
    .int()
    .describe('One more with every edit; 0 for the default, the simulated agent in every role.'),
  limits: roleLimitsSchema.describe(
    'What one run of each role may use. The runner stops an agent that goes past any of them.',
  ),
});

function profileBody({ revision, engines, limits }: AgentProfile): z.input<typeof profileSchema> {
  return {
    revision,
    planner: [...engines.planner],
    builder: [...engines.builder],
    qa: [...engines.qa],
    limits: roleLimitsJson(limits),
  };
}

/** The revision an `If-Match` names; undefined for one that is not a profile's `ETag`. */
function revisionOf(ifMatch: string): number | undefined {
  const digits = /^"(\d{1,9})"$/.exec(ifMatch.trim())?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** Registers reading and editing which engines fill each role (ADR 0043), and its limits. */
export function registerAgentProfileRoutes(app: FastifyInstance, deps: AgentProfileRouteDeps) {
  app.withTypeProvider<ZodTypeProvider>().get(
    url,
    {
      schema: {
        summary: 'Shows which engines may fill each role, and what a run of it may use',
        description:
          'ETag holds the revision: send it back as If-Match to edit. Engines are names; only a runner knows what each one starts.',
        tags,
        params,
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: profileSchema,
          400: problemResponse('Crewboard-Org-Id names another organization'),
          401: problemResponse('The request does not come from a signed-in person'),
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
      const profile = await readAgentProfile(
        { reader: deps.agentProfiles.reader, tracer: deps.tracer },
        context.value.orgId,
        signal,
      );
      reply.header('etag', `"${String(profile.revision)}"`);
      return profileBody(profile);
    },
  );

  writeRoute(app, deps.writeDeps, {
    method: 'PUT',
    url,
    organization: 'path',
    adminOnly: true,
    summary: 'Replaces which engines may fill each role, and what a run of it may use',
    description:
      'Send the ETag the profile was read with as If-Match, and a new Idempotency-Key for each edit. Jobs already waiting follow the new profile. Crewboard-Event-Seq holds the seq of its agent_profile.updated event.',
    tags,
    params,
    headers: z.object({
      'if-match': z.string().optional().describe('The ETag the profile was read with. Required.'),
    }),
    body: roles.extend({
      limits: roleLimitsSchema.optional().describe('Left out, the limits stay as they are.'),
    }),
    response: { 200: profileSchema },
    problems: {
      412: 'Someone edited the profile after it was read. Read it again.',
      422: 'A role has no engine, too many or one twice, a name is invalid, a limit is out of its range, or the Idempotency-Key was used for another request',
      428: 'The request has no If-Match header',
    },
    handler: async ({ request, body, context, transaction }) => {
      const ifMatch = request.headers['if-match'];
      if (ifMatch === undefined) {
        const problem = serverProblem(
          request,
          'IfMatchRequired',
          'Send the ETag the profile was read with as If-Match.',
        );
        return { status: problem.status, body: problem };
      }
      const updated = await updateAgentProfile(
        {
          clock: deps.clock,
          store: deps.agentProfiles.storeIn(transaction),
          tracer: deps.tracer,
        },
        {
          orgId: context.orgId,
          // No profile has a negative revision, so an unreadable tag matches none.
          expectedRevision: revisionOf(ifMatch) ?? -1,
          engines: body,
          ...(body.limits === undefined ? {} : { limits: roleLimitsOf(body.limits) }),
          updatedBy: signedInUserOf(context),
          traceId: deps.traceId(),
        },
      );
      if (!updated.ok) {
        return resultResponse(request, updated, { status: 200 });
      }
      return {
        status: 200,
        headers: { [eventSeqHeader]: String(updated.value.eventSeq) },
        body: profileBody(updated.value.profile),
      };
    },
  });
}
