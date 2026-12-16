import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { problemResponse } from '../http/problems.ts';
import { registerRunnerPairingHandler } from '../http/write-registry.ts';

/**
 * The two writes a runner makes before it has a credential, allowlisted apart from sign-in's
 * (ADR 0026 amends ADR 0020). A runner is not a browser, so unlike sign-in they need no Origin.
 * Both are safe to retry without an idempotency key: asking again only makes another request,
 * which expires, and claiming again is refused. Nothing else may be added.
 */
export const runnerPairingWrites = [
  'POST /v1/orgs/:org_id/runner-pairings',
  'POST /v1/orgs/:org_id/runner-pairings/:pairing_id/claim',
] as const;

export type RunnerPairingWrite = (typeof runnerPairingWrites)[number];

export interface RunnerPairingRouteOptions<
  ParamsSchema extends z.ZodType,
  BodySchema extends z.ZodType,
> {
  readonly route: RunnerPairingWrite;
  readonly summary: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly params: ParamsSchema;
  readonly body?: BodySchema;
  readonly response: Readonly<Record<number, z.ZodType>>;
  /** Descriptions of the specific problem responses the route sends, by status, for OpenAPI. */
  readonly problems?: Readonly<Record<number, string>>;
  readonly handler: (input: {
    readonly request: FastifyRequest;
    readonly reply: FastifyReply;
    readonly params: z.output<ParamsSchema>;
    readonly body: z.output<BodySchema>;
  }) => Promise<FastifyReply>;
}

/** Registers one of the two allowlisted runner pairing writes. Every other write uses `writeRoute`. */
export function runnerPairingRoute<
  ParamsSchema extends z.ZodType,
  BodySchema extends z.ZodType = z.ZodUndefined,
>(app: FastifyInstance, options: RunnerPairingRouteOptions<ParamsSchema, BodySchema>): void {
  if (!runnerPairingWrites.includes(options.route)) {
    throw new Error(`${options.route} is not an allowlisted runner pairing endpoint (ADR 0026).`);
  }
  const [method = '', url = ''] = options.route.split(' ');
  const handler = (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> =>
    options.handler({
      request,
      reply,
      // Safe: the route's schemas parsed both before the handler runs.
      params: request.params as z.output<ParamsSchema>,
      body: request.body as z.output<BodySchema>,
    });
  registerRunnerPairingHandler(handler);

  app.route({
    method,
    url,
    schema: {
      summary: options.summary,
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
      params: options.params,
      ...(options.body === undefined ? {} : { body: options.body }),
      response: {
        ...Object.fromEntries(
          Object.entries(options.problems ?? {}).map(([status, description]) => [
            status,
            problemResponse(description),
          ]),
        ),
        ...options.response,
      },
    },
    handler,
  });
}
