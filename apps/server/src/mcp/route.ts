// The board's MCP server (P1-29, ADR 0031): POST /v1/orgs/{org_id}/mcp, for the agents of runs. It
// is stateless: every request carries the run's capability token and gets a server of its own.
import { authenticateAgent, type CapabilityTokens } from '@crewboard/app';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { selectedOrganization } from '../auth/session-context.ts';
import { httpProblem, sendProblem, serverProblem } from '../http/problems.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { registerAgentToolHandler } from '../http/write-registry.ts';
import { registerProjectTool } from './project-tool.ts';
import { registerReadTools } from './read-tools.ts';
import { tokenRedactor } from './redact.ts';
import { registerRefusedTools } from './refused-tools.ts';
import type { AgentCaller, AgentToolDeps } from './tool-call.ts';
import { registerWriteTools } from './write-tools.ts';

/** Each run may send this many MCP messages in a sliding minute (ADR 0031). */
export const agentCallLimit = { limit: 300, windowMs: 60_000, maxClients: 10_000 };

export interface McpRouteDeps extends AgentToolDeps {
  readonly capabilityTokens: CapabilityTokens;
  readonly agentCallLimiter: RateLimiter;
}

const url = '/v1/orgs/:org_id/mcp';

/** JSON writes a byte of text as at most six, such as `\u0007`; the rest is the message around it. */
function bodyLimitFor(maxArtifactBytes: number): number {
  return maxArtifactBytes * 6 + 64 * 1024;
}

/** The token after `Bearer `. Whether it is a capability token is for the verifier to say. */
function bearerTokenOf(request: FastifyRequest): string | undefined {
  return /^Bearer ([A-Za-z0-9._-]+)$/.exec(request.headers.authorization ?? '')?.[1];
}

/**
 * The request as the MCP library takes it. Credentials stay behind: the library has no use for them,
 * and what it never sees it can neither log nor answer with.
 */
function webRequestOf(request: FastifyRequest, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined && name !== 'authorization' && name !== 'cookie') {
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
  }
  return new Request(new URL(request.url, 'http://crewboard.invalid'), {
    method: request.method,
    headers,
    signal,
  });
}

/** Serves one request. The library's own diagnostics may quote the agent, so they are redacted. */
function serveMcp(
  deps: AgentToolDeps,
  request: FastifyRequest,
  caller: AgentCaller,
): Promise<Response> {
  const diagnose = (message: string) => {
    request.log.debug({ mcp: caller.redact(message) }, 'the MCP library reported');
  };
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'crewboard', version: '0.0.0' });
      registerProjectTool(server, deps, caller);
      registerReadTools(server, deps, caller);
      registerWriteTools(server, deps, caller);
      registerRefusedTools(server, deps, caller, request.body);
      return server;
    },
    {
      onerror: (error) => {
        diagnose(error.message);
      },
      logger: {
        warn: (message) => {
          diagnose(String(message));
        },
      },
      // Nothing here changes while a client waits for it, so no stream is ever held open.
      maxSubscriptions: 0,
    },
  );
  return handler.fetch(webRequestOf(request, caller.signal), { parsedBody: request.body });
}

export function registerMcpRoute(app: FastifyInstance, deps: McpRouteDeps): void {
  const callers = new WeakMap<FastifyRequest, AgentCaller>();

  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const caller = callers.get(request);
    if (caller === undefined) {
      throw new Error('The MCP route ran without authenticating its caller.');
    }
    // Older clients may put several messages in one request; each counts.
    const messages = Array.isArray(request.body) ? request.body.length : 1;
    for (let message = 0; message < messages; message += 1) {
      const wait = deps.agentCallLimiter.take(caller.capability.runId);
      if (wait !== undefined) {
        return sendProblem(
          reply.header('retry-after', wait),
          serverProblem(
            request,
            'TooManyToolCalls',
            `A run may send at most ${String(agentCallLimit.limit)} messages a minute. Slow down.`,
          ),
        );
      }
    }
    return reply.send(await serveMcp(deps, request, caller));
  };
  registerAgentToolHandler(handler);

  app.route({
    method: 'POST',
    url,
    bodyLimit: bodyLimitFor(deps.maxArtifactBytes),
    // Left out of the OpenAPI document: MCP describes itself, through tools/list.
    schema: { hide: true },
    // Before the body is read: an unknown caller's is never parsed.
    onRequest: async (request, reply) => {
      const token = bearerTokenOf(request);
      const capability =
        token === undefined
          ? undefined
          : await authenticateAgent({ tokens: deps.capabilityTokens, tracer: deps.tracer }, token);
      if (token === undefined || capability?.ok !== true) {
        request.log.info('refused an MCP request without a valid capability token');
        return sendProblem(
          reply,
          serverProblem(
            request,
            'InvalidCapability',
            'Send the run’s capability token as a bearer token.',
          ),
        );
      }
      const organization = selectedOrganization(request, 'path');
      if (!organization.ok) {
        const { code, message } = organization.error;
        return sendProblem(reply, serverProblem(request, code, message));
      }
      if (organization.value !== capability.value.orgId) {
        return sendProblem(
          reply,
          serverProblem(
            request,
            'OrganizationMismatch',
            'The capability token is for another organization than the path names.',
          ),
        );
      }
      callers.set(request, {
        capability: capability.value,
        signal: requestSignalOf(request),
        redact: tokenRedactor(token),
        log: request.log,
      });
      return undefined;
    },
    handler,
  });

  // A client of an older revision asks for a stream of notifications first; MCP says to answer 405.
  app.get(url, { exposeHeadRoute: false, schema: { hide: true } }, (request, reply) =>
    sendProblem(
      reply.header('allow', 'POST'),
      httpProblem(request, 405, 'This MCP server has no notifications: send requests with POST.'),
    ),
  );
}
