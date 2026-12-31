import {
  approveRunnerPairing,
  claimRunnerPairing,
  defaultPageSize,
  listPendingPairings,
  listRunners,
  maxPageSize,
  requestRunnerPairing,
  revokeRunner,
} from '@crewboard/app';
import {
  defaultRunnerEngines,
  maxRunnerNameLength,
  pairingPollIntervalSeconds,
  parseRunnerEngines,
  tooManyPairingRequests,
} from '@crewboard/domain';
import { err, ok, OrgId, RunnerId, RunnerPairingId } from '@crewboard/kernel';
import { inCallerTrace } from '@crewboard/telemetry';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  encodeSecret,
  formatRunnerCredential,
  pollSecretOf,
  runnerOf,
} from '../auth/runner-credentials.ts';
import { runnerPairingRoute } from '../auth/runner-pairing-route.ts';
import { pathRouteOrganizationHeader, resultResponse, writeRoute } from '../http/idempotency.ts';
import { problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { idCursor, parseIdCursor } from './id-cursor.ts';
import { eventSeqHeader } from './projects.ts';
import {
  isoTime,
  noStore,
  organizationNotFound,
  orgParams,
  pairingNotFound,
  pairingParams,
  pairingPath,
  pendingPairingSchema,
  reportedEngines,
  runnerName,
  runnerSchema,
  sendDomainProblem,
  tags,
  type RunnerRouteDeps,
} from './runner-contract.ts';

export type { RunnerDeps } from './runner-contract.ts';

/** Registers pairing runners with the organization, and listing and revoking them (ADR 0026). */
export function registerRunnerRoutes(app: FastifyInstance, deps: RunnerRouteDeps): void {
  const pairingDeps = {
    clock: deps.clock,
    ids: deps.ids,
    random: deps.random,
    registry: deps.registry,
    tracer: deps.tracer,
  };
  const readDeps = { clock: deps.clock, registry: deps.registry, tracer: deps.tracer };

  runnerPairingRoute(app, {
    route: 'POST /v1/orgs/:org_id/runner-pairings',
    summary: 'A runner asks to pair with the organization',
    description:
      'Needs no credential. The runner shows the code in its log and keeps the poll secret; an admin approves by typing the code. The request expires after 10 minutes. Each client may ask 10 times in 10 minutes, and an organization holds at most 20 waiting requests.',
    tags,
    params: orgParams,
    body: z.object({
      name: z.string().max(maxRunnerNameLength * 4),
      engines: reportedEngines.optional(),
    }),
    response: {
      201: z.object({
        pairing_id: z.string(),
        code: z
          .string()
          .describe('Shown in the runner’s log, as KDPW-7QXM. Never shown elsewhere.'),
        poll_secret: z
          .string()
          .describe('Send it as a bearer token when claiming. Only its hash is stored.'),
        expires_at: z.string().describe('UTC, ISO 8601.'),
        poll_interval_seconds: z.number().int(),
      }),
    },
    problems: {
      404: 'There is no organization with this ID',
      422: 'The name, or the name of an engine, is invalid',
      429: 'Too many requests to pair, from this client or waiting in the organization',
    },
    handler: async ({ request, reply, params, body }) => {
      const wait = deps.pairingLimiter.take(deps.clientIpOf(request));
      if (wait !== undefined) {
        return sendDomainProblem(
          request,
          reply.header('retry-after', wait),
          tooManyPairingRequests,
        );
      }
      const orgId = OrgId.parse(params.org_id);
      if (!orgId.ok) {
        return sendDomainProblem(request, reply, organizationNotFound);
      }
      const engines = parseRunnerEngines(body.engines ?? defaultRunnerEngines);
      if (!engines.ok) {
        return sendDomainProblem(request, reply, engines.error);
      }
      const requested = await requestRunnerPairing(
        pairingDeps,
        { orgId: orgId.value, name: body.name, engines: engines.value },
        requestSignalOf(request),
      );
      if (!requested.ok) {
        if (requested.error.code === 'TooManyPairingRequests') {
          // The organization's waiting requests expire one by one.
          reply.header('retry-after', 60);
        }
        return sendDomainProblem(request, reply, requested.error);
      }
      const { pairing, code, pollSecret } = requested.value;
      return noStore(reply)
        .code(201)
        .send({
          pairing_id: pairing.id,
          code,
          poll_secret: encodeSecret(pollSecret),
          expires_at: isoTime(pairing.expiresAtEpochMs),
          poll_interval_seconds: pairingPollIntervalSeconds,
        });
    },
  });

  runnerPairingRoute(app, {
    route: 'POST /v1/orgs/:org_id/runner-pairings/:pairing_id/claim',
    summary: 'A runner collects its credential once its request is approved',
    description:
      'Send the poll secret as a bearer token. Answers 202 until an admin approves, then 200 with the credential, once; it is never shown again.',
    tags,
    params: pairingParams,
    response: {
      200: z.object({
        runner_id: z.string(),
        credential: z
          .string()
          .describe(
            'Starts with crewboard_runner_. Send it as a bearer token on runner endpoints.',
          ),
      }),
      202: z.object({ status: z.literal('waiting') }),
    },
    problems: {
      404: 'No such request, or the poll secret does not match it',
      409: 'The runner already collected its credential',
      410: 'The request expired',
    },
    handler: async ({ request, reply, params }) => {
      const path = pairingPath(params);
      const pollSecret = pollSecretOf(request);
      if (!path.ok || pollSecret === undefined) {
        return sendDomainProblem(request, reply, pairingNotFound);
      }
      const claimed = await claimRunnerPairing(
        pairingDeps,
        { ...path.value, pollSecret, traceId: deps.traceId() },
        requestSignalOf(request),
      );
      if (!claimed.ok) {
        return sendDomainProblem(request, reply, claimed.error);
      }
      if (claimed.value.kind === 'waiting') {
        return noStore(reply).code(202).send({ status: 'waiting' });
      }
      return noStore(reply)
        .code(200)
        .header(eventSeqHeader, String(claimed.value.eventSeq))
        .send({
          runner_id: claimed.value.runner.id,
          credential: formatRunnerCredential(claimed.value.credential),
        });
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/runner-pairings/:pairing_id/approve',
    organization: 'path',
    adminOnly: true,
    summary: 'Approves a runner by the code in its log',
    description:
      'A signed-in admin types the code the runner printed; the list of requests never shows it. After 5 wrong codes the request can no longer be approved.',
    tags,
    params: pairingParams,
    body: z.object({ code: z.string().max(64) }),
    response: { 200: pendingPairingSchema.extend({ approved_at: z.string() }) },
    problems: {
      404: 'The organization has no such request',
      409: 'The request was approved or claimed already, or too many wrong codes were typed',
      410: 'The request expired',
      422: 'The code is not the one in the runner’s log, or the Idempotency-Key was used for another request',
    },
    handler: async ({ request, body, params: path, context, transaction }) => {
      const pairingId = RunnerPairingId.parse(path.pairing_id);
      const approved = pairingId.ok
        ? await approveRunnerPairing(
            {
              clock: deps.clock,
              store: deps.runnerStoreIn(transaction),
              codes: deps.codes,
              tracer: deps.tracer,
            },
            { pairingId: pairingId.value, approvedBy: signedInUserOf(context), code: body.code },
          )
        : err(pairingNotFound);
      return resultResponse(
        request,
        approved.ok
          ? ok({
              id: approved.value.id,
              name: approved.value.name,
              requested_at: isoTime(approved.value.requestedAtEpochMs),
              expires_at: isoTime(approved.value.expiresAtEpochMs),
              approved_at: isoTime(approved.value.approvedAtEpochMs),
            })
          : approved,
        { status: 200 },
      );
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'DELETE',
    url: '/v1/orgs/:org_id/runners/:runner_id',
    organization: 'path',
    adminOnly: true,
    summary: 'Revokes a runner',
    description:
      'Its credential stops working on its next request. Crewboard-Event-Seq holds the seq of its runner.revoked event.',
    tags,
    params: z.object({ org_id: z.string(), runner_id: z.string() }),
    response: { 204: z.null().describe('Revoked.') },
    problems: { 404: 'The organization has no such runner, or it was revoked already' },
    handler: async ({ request, params: path, context, transaction }) => {
      const runnerId = RunnerId.parse(path.runner_id);
      const revoked = runnerId.ok
        ? await revokeRunner(
            { clock: deps.clock, store: deps.runnerStoreIn(transaction), tracer: deps.tracer },
            {
              runnerId: runnerId.value,
              revokedBy: signedInUserOf(context),
              traceId: deps.traceId(),
            },
          )
        : err({
            code: 'RunnerNotFound' as const,
            message: 'The organization has no such runner, or it was revoked already.',
          });
      if (!revoked.ok) {
        return resultResponse(request, revoked, { status: 204 });
      }
      return { status: 204, headers: { [eventSeqHeader]: String(revoked.value.eventSeq) } };
    },
  });

  const sessionGet = app.withTypeProvider<ZodTypeProvider>();

  sessionGet.get(
    '/v1/orgs/:org_id/runner-pairings',
    {
      schema: {
        summary: 'Lists the requests to pair that a member may approve now',
        description:
          'At most 20, oldest first. A request’s code is never listed: only the runner’s log shows it.',
        tags,
        params: orgParams,
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: z.object({ items: z.array(pendingPairingSchema) }),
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
      const pairings = await listPendingPairings(readDeps, context.value.orgId, signal);
      return {
        items: pairings.map((pairing) => ({
          id: pairing.id,
          name: pairing.name,
          requested_at: isoTime(pairing.requestedAtEpochMs),
          expires_at: isoTime(pairing.expiresAtEpochMs),
        })),
      };
    },
  );

  sessionGet.get(
    '/v1/orgs/:org_id/runners',
    {
      schema: {
        summary: 'Lists the organization’s runners, a page at a time',
        description: 'Revoked runners are left out.',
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
            items: z.array(runnerSchema).describe('In the order the runners were paired.'),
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
      const afterId = cursor === undefined ? ok(undefined) : parseIdCursor(RunnerId, cursor);
      if (!afterId.ok) {
        return sendProblem(reply, serverProblem(request, 'InvalidCursor', afterId.error.message));
      }
      const page = await listRunners(
        readDeps,
        { orgId: context.value.orgId, afterId: afterId.value, limit },
        signal,
      );
      return {
        items: page.runners.map(({ runner, status, currentJob }) => ({
          id: runner.id,
          name: runner.name,
          status,
          current_job:
            currentJob === undefined
              ? null
              : {
                  id: currentJob.jobId,
                  project_id: currentJob.projectId,
                  ticket_id: currentJob.ticketId,
                  ticket_key: currentJob.ticketKey,
                  ticket_title: currentJob.ticketTitle,
                  stage: currentJob.stage,
                  lease_expires_at: isoTime(currentJob.leaseExpiresAtEpochMs),
                },
          engines: [...runner.engines],
          downloads_dependencies: runner.downloadsDependencies,
          problem: runner.problem,
          last_seen_at: isoTime(runner.lastSeenAtEpochMs),
          paired_at: isoTime(runner.pairedAtEpochMs),
          approved_by: runner.approvedBy,
        })),
        next_cursor: page.nextAfterId === undefined ? null : idCursor(page.nextAfterId),
      };
    },
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/runners/me',
    {
      schema: {
        summary: 'Tells a runner who it is, and records that it was seen',
        description:
          'For runners only: send the runner credential as a bearer token. A session cookie is ignored.',
        tags,
        params: orgParams,
        response: {
          200: z.object({ id: z.string(), name: runnerName }),
          401: problemResponse('No valid runner credential for this organization'),
        },
      },
    },
    async (request, reply) => {
      const runner = await runnerOf(readDeps, request, request.params.org_id);
      if (!runner.ok) {
        return sendDomainProblem(request, reply, runner.error);
      }
      return inCallerTrace(request.raw, () =>
        Promise.resolve({ id: runner.value.id, name: runner.value.name }),
      );
    },
  );
}
