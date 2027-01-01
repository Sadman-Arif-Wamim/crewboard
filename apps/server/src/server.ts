import { randomUUID } from 'node:crypto';
import { recordRequestRoute, traceLogFields } from '@crewboard/telemetry';
import fastifyCookie from '@fastify/cookie';
import fastifySwagger from '@fastify/swagger';
import { fastify, LogController, type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { registerOriginCheck } from './auth/origin.ts';
import { createClientIpResolver } from './http/client-ip.ts';
import { registerAuthRoutes, type AuthDeps } from './auth/routes.ts';
import { registerFeedRoutes, type FeedDeps } from './feed/routes.ts';
import type { LogLevel } from './config.ts';
import {
  clientErrorHandler,
  frameworkErrorHandler,
  registerErrorHandling,
} from './http/error-handler.ts';
import { registerFencedWriteGuard } from './http/fenced-write.ts';
import { createOpenApiTransform, withOptionalBodies } from './http/openapi-transform.ts';
import { registerWriteGuard } from './http/idempotency.ts';
import { requestLogFields, responseLogFields } from './http/log-serializers.ts';
import { registerRequestSignal } from './http/request-signal.ts';
import { registerSecurityHeaders, securityHeaders } from './http/security-headers.ts';
import { problemJsonSchema } from './http/problems.ts';
import { registerMcpRoute } from './mcp/route.ts';
import { registerAgentProfileRoutes } from './routes/agent-profile.ts';
import { registerBriefRoutes } from './routes/briefs.ts';
import { registerExportRoutes } from './routes/exports.ts';
import { registerHealthRoutes, type HealthDeps } from './routes/health.ts';
import { registerImportRoutes } from './routes/imports.ts';
import { registerInviteRoutes } from './routes/invites.ts';
import { registerMemberRoutes } from './routes/members.ts';
import { registerProjectRoutes, type ProjectDeps } from './routes/projects.ts';
import { registerReviewRoutes } from './routes/reviews.ts';
import { registerRunnerRoutes, type RunnerDeps } from './routes/runners.ts';
import { registerRunRoutes } from './routes/runs.ts';
import { registerStageJobRoutes, type StageJobRouteConfig } from './routes/stage-jobs.ts';
import { registerProjectSummaryRoute } from './routes/project-summary.ts';
import { registerSeedRoutes } from './routes/seeds.ts';
import { registerTicketBlockerRoutes } from './routes/ticket-blockers.ts';
import { registerTicketDraftRoutes } from './routes/ticket-drafts.ts';
import { registerTicketLabelRoutes } from './routes/ticket-labels.ts';
import { registerTicketHistoryRoutes } from './routes/ticket-history.ts';
import { ticketJsonSchema } from './routes/ticket-body.ts';
import { registerTicketRoutes, type TicketDeps } from './routes/tickets.ts';
import { registerStaticSite } from './web/static-site.ts';

export interface ServerOptions {
  readonly logLevel: LogLevel;
  /** How long a request may run before its signal aborts (http/request-signal.ts). */
  readonly requestTimeoutMs: number;
  /** Where JSON log lines go. Defaults to standard output; tests pass their own stream. */
  readonly logStream?: NodeJS.WritableStream;
  /** The board's production build. Without it the server serves the API only. */
  readonly webRoot?: string;
  /** Proxies whose X-Forwarded-For names the client. Without them, the direct peer is. */
  readonly trustedProxies?: readonly string[];
}

export interface ServerDeps extends HealthDeps {
  readonly auth: AuthDeps;
  readonly feed: FeedDeps;
  readonly projects: ProjectDeps;
  readonly runners: RunnerDeps;
  readonly stageJobs: StageJobRouteConfig;
  readonly tickets: TicketDeps;
}

/** Accepted from an incoming `x-request-id`; anything else is replaced by a new UUID. */
const requestIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Builds the HTTP server without starting it, so tests can call it with `inject()`. Every
 * dependency is passed in; the composition root in main.ts wires the real ones.
 */
export async function buildServer(
  options: ServerOptions,
  deps: ServerDeps,
): Promise<FastifyInstance> {
  const headers = securityHeaders(deps.auth.webAuthn.allowedOrigins);
  const clientIpOf = createClientIpResolver(options.trustedProxies ?? []);
  const app = fastify({
    logger: {
      level: options.logLevel,
      redact: ['req.headers.authorization', 'req.headers.cookie'],
      serializers: { req: requestLogFields, res: responseLogFields },
      // Adds trace_id and span_id to every line logged inside a traced request.
      mixin: traceLogFields,
      ...(options.logStream === undefined ? {} : { stream: options.logStream }),
    },
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    genReqId: (request) => {
      const incoming = request.headers['x-request-id'];
      return typeof incoming === 'string' && requestIdPattern.test(incoming)
        ? incoming
        : randomUUID();
    },
    // Fastify's own error responses are replaced by problem responses (http/error-handler.ts).
    return503OnClosing: false,
    frameworkErrors: frameworkErrorHandler(headers),
    clientErrorHandler,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    // Names the request's span after its route template, never after the raw URL.
    if (request.routeOptions.url !== undefined) {
      recordRequestRoute(request.routeOptions.url);
    }
  });
  registerRequestSignal(app, { timeoutMs: options.requestTimeoutMs });
  // Before the hooks that answer a request themselves, so their answers carry the headers.
  registerSecurityHeaders(app, headers);
  registerErrorHandling(app);
  // Every write route must be registered with writeRoute, which makes it idempotent.
  registerWriteGuard(app);
  // Every write on a stage job must check the runner's fencing token.
  registerFencedWriteGuard(app);

  // Registered before the routes, so it sees every route as it is added.
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'crewboard API', version: '0.0.0' },
      components: {
        schemas: {
          // Emitted once here; routes refer to it through openApiComponents.
          Problem: problemJsonSchema,
          Ticket: ticketJsonSchema,
        },
      },
    },
    transform: createOpenApiTransform(),
    transformObject: (document) =>
      'openapiObject' in document
        ? withOptionalBodies(document.openapiObject)
        : document.swaggerObject,
  });

  // Before the origin check, which reads the session cookie.
  await app.register(fastifyCookie);
  registerOriginCheck(app, deps.auth.webAuthn.allowedOrigins);

  registerHealthRoutes(app, deps);
  const writeDeps = registerAuthRoutes(app, deps.auth, clientIpOf);
  const routeDeps = {
    writeDeps,
    clock: deps.auth.clock,
    ids: deps.auth.ids,
    tracer: deps.auth.tracer,
    traceId: deps.auth.traceId,
  };
  registerMemberRoutes(app, { ...deps.auth.members, ...routeDeps });
  registerInviteRoutes(app, { ...deps.auth.invites, ...routeDeps });
  registerProjectRoutes(app, { ...deps.projects, ...routeDeps });
  registerProjectSummaryRoute(app, {
    ...routeDeps,
    summaryReader: deps.stageJobs.agentTools.summaryReader,
  });
  await registerImportRoutes(app, { ...deps.projects, ...routeDeps });
  registerExportRoutes(app, {
    ...deps.projects,
    ...routeDeps,
    runReader: deps.stageJobs.runReader,
  });
  registerTicketRoutes(app, { ...deps.tickets, ...routeDeps });
  registerTicketBlockerRoutes(app, { ...deps.tickets, ...routeDeps });
  registerTicketDraftRoutes(app, { ...deps.tickets, ...routeDeps });
  registerTicketLabelRoutes(app, { ...deps.tickets, ...routeDeps });
  registerTicketHistoryRoutes(app, { ...deps.tickets, ...routeDeps });
  registerReviewRoutes(app, { ...deps.tickets, ...routeDeps });
  registerBriefRoutes(app, { ...deps.tickets, ...routeDeps });
  registerRunRoutes(app, {
    ...routeDeps,
    runReader: deps.stageJobs.runReader,
    traceUrlTemplate: deps.stageJobs.traceUrlTemplate,
  });
  registerRunnerRoutes(app, {
    ...deps.runners,
    ...routeDeps,
    random: deps.auth.random,
    clientIpOf,
  });
  registerStageJobRoutes(app, {
    ...deps.stageJobs,
    ...routeDeps,
    registry: deps.runners.registry,
    briefReader: deps.tickets.briefReader,
  });
  registerAgentProfileRoutes(app, {
    ...routeDeps,
    agentProfiles: deps.stageJobs.agentProfiles,
  });
  registerMcpRoute(app, {
    ...deps.stageJobs.agentTools,
    ...routeDeps,
    random: deps.auth.random,
    idempotentWrites: deps.auth.idempotentWrites,
    ticketReader: deps.tickets.ticketReader,
    stageJobReader: deps.stageJobs.stageJobReader,
    stageJobStoreIn: deps.stageJobs.stageJobStoreIn,
    progressStoreIn: deps.stageJobs.progressStoreIn,
    briefStoreIn: deps.tickets.briefStoreIn,
    capabilityTokens: deps.stageJobs.capabilityTokens,
    agentCallLimiter: deps.stageJobs.agentCallLimiter,
  });
  registerSeedRoutes(app, {
    sessions: { clock: deps.auth.clock, store: deps.auth.identityStore, tracer: deps.auth.tracer },
    sessionLimiter: deps.auth.sessionLimiter,
  });
  registerFeedRoutes(app, {
    ...deps.feed,
    runs: deps.stageJobs.runReader,
    progressHub: deps.stageJobs.progressHub,
    sessions: { clock: deps.auth.clock, store: deps.auth.identityStore, tracer: deps.auth.tracer },
    sessionLimiter: deps.auth.sessionLimiter,
    random: deps.auth.random,
    ioTimeoutMs: options.requestTimeoutMs,
  });
  app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  if (options.webRoot !== undefined) {
    await registerStaticSite(app, { rootDir: options.webRoot });
  }

  return app;
}
