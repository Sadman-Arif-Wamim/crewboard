import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { ClientIpOf } from '../http/client-ip.ts';
import { problemResponse } from '../http/problems.ts';
import { takeOrThrow, type RateLimiter } from '../http/rate-limit.ts';
import { registerPreAuthHandler } from '../http/write-registry.ts';

/**
 * The only write endpoints that run before the caller is known, so `writeRoute` cannot scope
 * an idempotency key to them. Each is safe to retry without one: an options request only issues
 * a new challenge, and completing a ceremony uses its challenge up, so a retry is refused, or
 * told to sign in when the passkey it registered exists (ADR 0020). Looking up an invite changes
 * nothing (ADR 0060). Nothing else may be added.
 */
export const preAuthWrites = [
  'POST /v1/auth/sign-up/options',
  'POST /v1/auth/sign-up',
  'POST /v1/auth/sign-up/invite',
  'POST /v1/auth/sign-in/options',
  'POST /v1/auth/sign-in',
  'POST /v1/invite/lookup',
] as const;

export type PreAuthWrite = (typeof preAuthWrites)[number];

/** Whether the request is for one of the allowlisted endpoints. */
export function isPreAuthWrite(request: FastifyRequest): boolean {
  const route = `${request.method} ${request.routeOptions.url ?? ''}`;
  return preAuthWrites.some((write) => write === route);
}

export interface PreAuthInput<Body> {
  readonly request: FastifyRequest;
  /** For setting the session cookie. */
  readonly reply: FastifyReply;
  /** The request body, parsed by the route's body schema. */
  readonly body: Body;
}

export interface PreAuthRouteOptions<BodySchema extends z.ZodType> {
  readonly route: PreAuthWrite;
  readonly summary: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly body?: BodySchema;
  /** Counted for every request to the route, before its body is read. */
  readonly limit: { readonly limiter: RateLimiter; readonly clientIpOf: ClientIpOf };
  readonly response: Readonly<Record<number, z.ZodType>>;
  /** Descriptions of the specific problem responses the route sends, by status, for OpenAPI. */
  readonly problems?: Readonly<Record<number, string>>;
  readonly handler: (input: PreAuthInput<z.output<BodySchema>>) => Promise<FastifyReply>;
}

/**
 * Registers one of the allowlisted endpoints. Browsers must send it an allowed
 * `Origin` (auth/origin.ts). Every other write must use `writeRoute`.
 */
export function preAuthRoute<BodySchema extends z.ZodType = z.ZodUndefined>(
  app: FastifyInstance,
  options: PreAuthRouteOptions<BodySchema>,
): void {
  if (!preAuthWrites.includes(options.route)) {
    throw new Error(`${options.route} is not an allowlisted pre-auth endpoint (ADR 0020).`);
  }
  const [method = '', url = ''] = options.route.split(' ');
  const handler = (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> =>
    options.handler({
      request,
      reply,
      // Safe: the route's body schema parsed the body before the handler runs.
      body: request.body as z.output<BodySchema>,
    });
  registerPreAuthHandler(handler);

  app.route({
    method,
    url,
    schema: {
      summary: options.summary,
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
      ...(options.body === undefined ? {} : { body: options.body }),
      response: {
        403: problemResponse('The request did not come from an allowed Origin'),
        429: problemResponse('Too many such requests from this client'),
        ...Object.fromEntries(
          Object.entries(options.problems ?? {}).map(([status, description]) => [
            status,
            problemResponse(description),
          ]),
        ),
        ...options.response,
      },
    },
    onRequest: (request, _reply, done) => {
      takeOrThrow(options.limit.limiter, options.limit.clientIpOf(request));
      done();
    },
    handler,
  });
}
