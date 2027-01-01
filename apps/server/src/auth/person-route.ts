import type { Session } from '@crewboard/domain';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ClientIpOf } from '../http/client-ip.ts';
import { problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { takeOrThrow, type RateLimiter } from '../http/rate-limit.ts';
import { registerPersonHandler } from '../http/write-registry.ts';
import { sessionTokenOf } from './cookies.ts';
import type { SessionResolvers } from './session-context.ts';

/**
 * The only writes a signed-in person makes for themselves, not for an organization, so that someone
 * who belongs to none can still make them (ADR 0059). `writeRoute` scopes its idempotency records by
 * organization, so an endpoint belongs here only if sending it twice does nothing more than once.
 */
export const personWrites = ['POST /v1/auth/sign-out', 'POST /v1/invite/accept'] as const;
export type PersonWrite = (typeof personWrites)[number];

export interface PersonInput<Body> {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly session: Session;
  /** The token that signs the person in. */
  readonly token: Uint8Array;
  /** The request body, parsed by the route's body schema. */
  readonly body: Body;
}

const unusedHeader = z
  .string()
  .optional()
  .describe('Accepted and not used: this write acts for a person, not for an organization.');
/** What clients send with a write that acts for an organization. */
const headers = z.looseObject({
  'idempotency-key': unusedHeader,
  'crewboard-org-id': unusedHeader,
});

export interface PersonRouteOptions<BodySchema extends z.ZodType> {
  readonly route: PersonWrite;
  readonly summary: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly body?: BodySchema;
  /** Counted by client address for every request to the route, before its body is read. */
  readonly limit?: { readonly limiter: RateLimiter; readonly clientIpOf: ClientIpOf };
  readonly response: Readonly<Record<number, z.ZodType>>;
  /** Descriptions of the specific problem responses the route sends, by status, for OpenAPI. */
  readonly problems?: Readonly<Record<number, string>>;
  readonly handler: (input: PersonInput<z.output<BodySchema>>) => Promise<FastifyReply>;
}

/**
 * Registers one of the allowlisted endpoints. It needs a session, and a browser must send it an
 * allowed `Origin` (auth/origin.ts). An `Idempotency-Key` or organization is accepted and not used:
 * clients of the release before send both. Every other write must use `writeRoute`.
 */
export function personRoute<BodySchema extends z.ZodType = z.ZodUndefined>(
  app: FastifyInstance,
  sessionOf: SessionResolvers['sessionOf'],
  options: PersonRouteOptions<BodySchema>,
): void {
  if (!personWrites.includes(options.route)) {
    throw new Error(`${options.route} is not an allowlisted endpoint of a person (ADR 0059).`);
  }
  const [method = '', url = ''] = options.route.split(' ');
  const { limit } = options;
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const session = await sessionOf(request);
    if (!session.ok) {
      return sendProblem(reply, serverProblem(request, session.error.code, session.error.message));
    }
    const token = sessionTokenOf(request);
    if (token === undefined) {
      throw new Error('A signed-in request has no session token.');
    }
    return options.handler({
      ...{ request, reply, session: session.value, token },
      // Safe: the route's body schema parsed the body before the handler runs.
      body: request.body as z.output<BodySchema>,
    });
  };
  registerPersonHandler(handler);

  app.route({
    method,
    url,
    schema: {
      summary: options.summary,
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      response: {
        401: problemResponse('Nobody is signed in'),
        403: problemResponse('The request did not come from an allowed Origin'),
        ...Object.fromEntries(
          Object.entries(options.problems ?? {}).map(([status, description]) => [
            status,
            problemResponse(description),
          ]),
        ),
        ...options.response,
      },
    },
    ...(limit === undefined
      ? {}
      : {
          onRequest: (request: FastifyRequest, _reply: FastifyReply, done: () => void) => {
            takeOrThrow(limit.limiter, limit.clientIpOf(request));
            done();
          },
        }),
    handler,
  });
}
