// Every write endpoint is idempotent (architecture rule 6, ADRs 0014 and 0018). Write routes are
// registered with `writeRoute`, whose hooks require an `Idempotency-Key`, establish who is
// calling, fingerprint the request and run the handler at most once per caller and key. The
// guard installed by `registerWriteGuard` refuses any write route registered another way, except
// the few endpoints that `preAuthRoute` (ADR 0020) and `personRoute` (ADR 0059) allowlist.
import {
  replayableHeaders,
  requestFingerprint,
  type IdempotentRequest,
  type IdempotentWrites,
  type JsonValue,
  type OrgTransaction,
  type RecordedResponse,
  type ReplayableHeaders,
} from '@crewboard/db';
import { assertNever, err, ok, type Result } from '@crewboard/kernel';
import { inCallerTrace, recordSpanAttributes } from '@crewboard/telemetry';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  domainProblem,
  problemContentType,
  problemResponse,
  problemSchema,
  sendProblem,
  serverProblem,
  type KnownDomainError,
} from './problems.ts';
import type { RunnerUnauthenticated } from '@crewboard/domain';
import type { OrganizationSource, RequestContext, RequestContextOf } from './request-context.ts';
import { requestSignalOf } from './request-signal.ts';
import { isRegisteredWriteHandler, registerIdempotentHandler } from './write-registry.ts';

export const writeMethods = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type WriteMethod = (typeof writeMethods)[number];

export function isWriteMethod(method: string): method is WriteMethod {
  return (writeMethods as readonly string[]).includes(method.toUpperCase());
}

export interface WriteDeps {
  readonly requestContextOf: RequestContextOf;
  readonly idempotentWrites: IdempotentWrites;
}

/** What a write handler answers. Only allowlisted headers can be set, so a replay repeats them all. */
export interface WriteResponse {
  readonly status: number;
  readonly headers?: ReplayableHeaders;
  /** Absent for a response without a body, such as `204`. */
  readonly body?: unknown;
}

export interface WriteInput<Body, Params = undefined> {
  readonly request: FastifyRequest;
  /** The request body, parsed by the route's body schema. */
  readonly body: Body;
  /** The path parameters, parsed by the route's params schema. */
  readonly params: Params;
  readonly context: RequestContext;
  /** The write and its idempotency record commit together in this transaction. */
  readonly transaction: OrgTransaction;
}

/**
 * A write only paired runners make, authenticated by their credential instead of a session. Its
 * route is under `/v1/orgs/:org_id/`, and the credential must belong to that organization.
 */
export interface RunnerCaller {
  readonly kind: 'runner';
  readonly contextOf: (
    request: FastifyRequest,
  ) => Promise<Result<RequestContext, RunnerUnauthenticated>>;
}

export interface WriteRouteOptions<
  BodySchema extends z.ZodType,
  ParamsSchema extends z.ZodType = z.ZodUndefined,
> {
  readonly method: WriteMethod;
  readonly url: string;
  /**
   * Where the organization comes from: `path` for routes under `/v1/orgs/:org_id/`, which every
   * new organization-scoped route is (ADR 0020). Defaults to the `Crewboard-Org-Id` header.
   */
  readonly organization?: OrganizationSource;
  /** Only an admin of the organization may make this write; a member gets 403 (ADR 0041). */
  readonly adminOnly?: true;
  /** Set for a runner's write; without it, the caller is a signed-in person. */
  readonly caller?: RunnerCaller;
  /**
   * Records the handler in one more registry before the route is added, so a guard watching
   * routes being added can see it: fencedRunnerRoute's (fenced-write.ts).
   */
  readonly registerHandler?: (handler: object) => void;
  readonly summary: string;
  /**
   * What the operation does beyond its summary, for OpenAPI. Use it rather than `.describe()` on
   * a response schema that is a named component, which would inline a copy of it.
   */
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly body?: BodySchema;
  /**
   * The body's media type when it is not JSON, such as a git bundle. The route's own content
   * parser turns the body into what `body` describes.
   */
  readonly bodyContentType?: string;
  /** Headers the route documents and checks beside the Idempotency-Key. */
  readonly headers?: z.ZodObject;
  readonly params?: ParamsSchema;
  /** The schema of each success response, by status. A body is stored as its schema outputs it. */
  readonly response: Readonly<Record<number, z.ZodType>>;
  /** Descriptions of the specific problem responses the route sends, by status, for OpenAPI. */
  readonly problems?: Readonly<Record<number, string>>;
  readonly bodyLimit?: number;
  /**
   * The body may take longer to arrive than a request may run, as a large file does. The request's
   * signal then has no timeout; the write itself, once the body is here, still has one. A person who
   * sent it must still be a member once it is here (ADR 0059).
   */
  readonly streaming?: true;
  /**
   * Runs once the caller is known, before the body is read. It lets the request go on by returning
   * nothing, or answers it and returns the reply: a large body then never arrives for nothing.
   */
  readonly admit?: (
    request: FastifyRequest,
    reply: FastifyReply,
    context: RequestContext,
  ) => Promise<FastifyReply | undefined>;
  readonly handler: (
    input: WriteInput<z.output<BodySchema>, z.output<ParamsSchema>>,
  ) => Promise<WriteResponse>;
}

/**
 * Makes the server refuse, at startup, any POST, PUT, PATCH or DELETE route that was not
 * registered with `writeRoute`. Call it before adding routes.
 */
export function registerWriteGuard(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.some(isWriteMethod) && !isRegisteredWriteHandler(route.handler)) {
      throw new Error(
        `${methods.join(',')} ${route.url} is a write endpoint registered without writeRoute; every write must be idempotent (ADR 0014).`,
      );
    }
  });
}

/** How long the write of a `streaming` route may take once its body has arrived. */
const streamedWriteTimeoutMs = 10_000;

const maxKeyLength = 255;
const quotedKey = /^"((?:[\x20\x21\x23-\x5B\x5D-\x7E]|\\["\\])*)"$/;
const bareKey = /^[A-Za-z0-9._~:+/=-]+$/;

/**
 * Parses an `Idempotency-Key` header: a structured-field string, as the IETF draft sends it
 * (`"8e03978e-40d5-43e8-bc93-6894a57f9324"`), or the same characters a UUID or base64 value
 * uses, unquoted. The key is 1 to 255 printable ASCII characters.
 */
export function parseIdempotencyKey(
  header: string | readonly string[] | undefined,
): Result<string, string> {
  if (header === undefined) {
    return err('Send an Idempotency-Key header with every write request.');
  }
  if (typeof header !== 'string') {
    return err('Send exactly one Idempotency-Key header.');
  }
  const value = header.trim();
  const quoted = quotedKey.exec(value);
  const key = quoted?.[1]?.replace(/\\(["\\])/g, '$1') ?? (bareKey.test(value) ? value : undefined);
  if (key === undefined) {
    return err('The Idempotency-Key must be a quoted string of printable ASCII characters.');
  }
  if (key.length === 0 || key.length > maxKeyLength) {
    return err(`The Idempotency-Key must be 1 to ${String(maxKeyLength)} characters long.`);
  }
  return ok(key);
}

/** A write handler's answer for a use case's result: its value, or the problem for its error. */
export function resultResponse(
  request: FastifyRequest,
  result: Result<unknown, KnownDomainError>,
  success: { readonly status: number; readonly headers?: ReplayableHeaders },
): WriteResponse {
  if (!result.ok) {
    const problem = domainProblem(request, result.error);
    return { status: problem.status, body: problem };
  }
  return { ...success, body: result.value };
}

/**
 * Turns a handler's answer into what is stored: the body as its response schema outputs it, which
 * is what the client receives, now and on every replay. A body without a schema is a bug.
 */
function toRecorded(
  successSchemas: Readonly<Record<number, z.ZodType>>,
  response: WriteResponse,
): RecordedResponse {
  const headers = response.headers ?? {};
  if (response.body === undefined) {
    return { status: response.status, headers, body: null };
  }
  const schema = response.status >= 400 ? problemSchema : successSchemas[response.status];
  if (schema === undefined) {
    throw new Error(`The route has no response schema for status ${String(response.status)}.`);
  }
  const output: unknown = schema.parse(response.body);
  // Safe: JSON.parse of JSON text yields only JSON values, and the store checks the value again
  // before writing it.
  const body = JSON.parse(JSON.stringify(output)) as JsonValue;
  return { status: response.status, headers, body };
}

function sendRecorded(
  reply: FastifyReply,
  response: RecordedResponse,
  replayed: boolean,
): FastifyReply {
  reply.code(response.status);
  for (const name of replayableHeaders) {
    const value = response.headers[name];
    if (value !== undefined) {
      reply.header(name, value);
    }
  }
  if (replayed) {
    reply.header('idempotent-replayed', 'true');
  }
  if (response.body === null) {
    return reply.send();
  }
  return reply
    .type(response.status >= 400 ? problemContentType : 'application/json')
    .send(JSON.stringify(response.body));
}

const idempotencyKeyHeader = z
  .string()
  .describe(
    'A key unique to this write, such as a UUID, sent again unchanged on every retry. Keys are remembered for 24 hours per caller.',
  );

/** `Crewboard-Org-Id` on a route whose path names the organization (ADR 0020). */
export const pathRouteOrganizationHeader = z
  .string()
  .optional()
  .describe('Not needed: the path names the organization. If sent, it must name the same one.');

/** The headers a write route documents, by where it finds its organization. */
const writeHeaders = {
  header: z.looseObject({
    'idempotency-key': idempotencyKeyHeader,
    'crewboard-org-id': z
      .string()
      .optional()
      .describe(
        'The organization the write acts for, one the signed-in person belongs to; GET /v1/me lists them. Required with a session cookie.',
      ),
  }),
  path: z.looseObject({
    'idempotency-key': idempotencyKeyHeader,
    'crewboard-org-id': pathRouteOrganizationHeader,
  }),
} as const satisfies Record<OrganizationSource, z.ZodType>;

/** Registers a write endpoint. Its handler runs at most once per caller and `Idempotency-Key`. */
export function writeRoute<
  BodySchema extends z.ZodType = z.ZodUndefined,
  ParamsSchema extends z.ZodType = z.ZodUndefined,
>(
  app: FastifyInstance,
  deps: WriteDeps,
  options: WriteRouteOptions<BodySchema, ParamsSchema>,
): void {
  const organization = options.caller === undefined ? (options.organization ?? 'header') : 'path';
  const contextOf = async (request: FastifyRequest) => {
    if (options.caller !== undefined) {
      const context = await options.caller.contextOf(request);
      return context.ok ? context : err(domainProblem(request, context.error));
    }
    const context = await deps.requestContextOf(request, requestSignalOf(request), organization);
    if (!context.ok) {
      return err(serverProblem(request, context.error.code, context.error.message));
    }
    return options.adminOnly === true && context.value.role !== 'admin'
      ? err(serverProblem(request, 'AdminRequired', 'Only an organization admin may do this.'))
      : context;
  };
  const admitted = new WeakMap<
    FastifyRequest,
    { readonly context: RequestContext; readonly key: string }
  >();
  const prepared = new WeakMap<
    FastifyRequest,
    { readonly context: RequestContext; readonly request: IdempotentRequest }
  >();

  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const write = prepared.get(request);
    if (write === undefined) {
      throw new Error('A write route ran without its idempotency hooks.');
    }
    if (options.streaming === true && options.caller === undefined) {
      const still = await contextOf(request);
      if (!still.ok) {
        return sendProblem(reply, still.error);
      }
    }
    const run = () =>
      deps.idempotentWrites.run(
        write.request,
        async (transaction) => {
          const response = await options.handler({
            request,
            // Safe: the route's body schema parsed the body before the handler runs.
            body: request.body as z.output<BodySchema>,
            // Safe: the route's params schema parsed the parameters before the handler runs.
            params: request.params as z.output<ParamsSchema>,
            context: write.context,
            transaction,
          });
          return toRecorded(options.response, response);
        },
        {
          signal:
            options.streaming === true
              ? AbortSignal.any([
                  requestSignalOf(request),
                  AbortSignal.timeout(streamedWriteTimeoutMs),
                ])
              : requestSignalOf(request),
        },
      );
    // An authenticated runner's work joins the trace it sent (ADR 0041).
    const outcome = await (options.caller === undefined ? run() : inCallerTrace(request.raw, run));
    recordSpanAttributes({ 'crewboard.idempotency.outcome': outcome.kind });
    switch (outcome.kind) {
      case 'completed':
        return sendRecorded(reply, outcome.response, false);
      case 'replayed':
        request.log.info({ idempotency_outcome: outcome.kind }, 'replayed a stored response');
        return sendRecorded(reply, outcome.response, true);
      case 'key-reused':
        request.log.info({ idempotency_outcome: outcome.kind }, 'refused a reused idempotency key');
        return sendProblem(
          reply,
          serverProblem(
            request,
            'IdempotencyKeyReused',
            'This Idempotency-Key was already used for a different request. Send a new key.',
          ),
        );
      case 'in-flight':
        request.log.info({ idempotency_outcome: outcome.kind }, 'refused a key still in use');
        return sendProblem(
          reply,
          serverProblem(
            request,
            'IdempotencyKeyInFlight',
            'A request with this Idempotency-Key is still being processed. Retry it later.',
          ),
        );
      default:
        return assertNever(outcome);
    }
  };
  registerIdempotentHandler(handler);
  options.registerHandler?.(handler);

  app.route({
    method: options.method,
    url: options.url,
    ...(options.bodyLimit === undefined ? {} : { bodyLimit: options.bodyLimit }),
    ...(options.streaming === undefined ? {} : { config: { streaming: options.streaming } }),
    schema: {
      summary: options.summary,
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
      headers:
        options.headers === undefined
          ? writeHeaders[organization]
          : writeHeaders[organization].extend(options.headers.shape),
      ...(options.body === undefined
        ? {}
        : options.bodyContentType === undefined
          ? { body: options.body }
          : { body: { content: { [options.bodyContentType]: { schema: options.body } } } }),
      ...(options.params === undefined ? {} : { params: options.params }),
      response: {
        400: problemResponse(
          organization === 'path'
            ? 'The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization'
            : 'The request, its Idempotency-Key or its Crewboard-Org-Id is invalid',
        ),
        ...(options.caller === undefined
          ? {
              401: problemResponse('The request does not say who sent it'),
              403: problemResponse(
                'The caller is not a member of the selected organization, or the Origin is not allowed',
              ),
            }
          : {
              401: problemResponse('No valid runner credential for this organization'),
              403: problemResponse('The Origin is not allowed'),
            }),
        409: problemResponse('A request with the same Idempotency-Key is still being processed'),
        422: problemResponse('The Idempotency-Key was already used for a different request'),
        ...Object.fromEntries(
          Object.entries(options.problems ?? {}).map(([status, description]) => [
            status,
            problemResponse(description),
          ]),
        ),
        ...options.response,
      },
    },
    // Before the body is read: a request that cannot be run is refused without parsing it.
    onRequest: async (request, reply) => {
      const context = await contextOf(request);
      if (!context.ok) {
        return sendProblem(reply, context.error);
      }
      const key = parseIdempotencyKey(request.headers['idempotency-key']);
      if (!key.ok) {
        return sendProblem(reply, serverProblem(request, 'IdempotencyKeyRequired', key.error));
      }
      admitted.set(request, { context: context.value, key: key.value });
      return options.admit?.(request, reply, context.value);
    },
    // After parsing, before validation: the fingerprint covers the body exactly as sent, before
    // the schema strips or converts anything.
    preValidation: async (request, reply) => {
      const admission = admitted.get(request);
      if (admission === undefined) {
        throw new Error('A write route was parsed without being admitted.');
      }
      const fingerprint = requestFingerprint({
        method: request.method,
        path: request.url,
        body: request.body,
      });
      if (!fingerprint.ok) {
        return sendProblem(
          reply,
          serverProblem(request, 'UnfingerprintableBody', fingerprint.error.message),
        );
      }
      prepared.set(request, {
        context: admission.context,
        request: {
          scope: { orgId: admission.context.orgId, principal: admission.context.principal },
          key: admission.key,
          fingerprint: fingerprint.value,
        },
      });
      return undefined;
    },
    handler,
  });
}
