import type { SessionDeps } from '@crewboard/app';
import { seeds } from '@crewboard/domain';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { RateLimiter } from '../http/rate-limit.ts';
import { createSessionResolvers } from '../auth/session-context.ts';
import { problemResponse, sendProblem, serverProblem } from '../http/problems.ts';

const seedSchema = z.object({
  name: z.string().describe('What a new project sends as its seed.'),
  title: z.string().describe('A short title to show for it.'),
  description: z.string().describe('One line on what its repository holds.'),
});

/**
 * Registers the list of seeds a project can start from. It acts for no organization: every
 * organization can use every seed.
 */
export function registerSeedRoutes(
  app: FastifyInstance,
  deps: { readonly sessions: SessionDeps; readonly sessionLimiter: RateLimiter },
): void {
  const { sessionOf } = createSessionResolvers(deps.sessions, deps.sessionLimiter);
  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/seeds',
    {
      schema: {
        summary: 'The seeds a new project’s repository can start from',
        description: 'A project that names none of them starts with an empty repository instead.',
        tags: ['projects'],
        response: {
          200: z.object({ items: z.array(seedSchema).describe('In a stable order.') }),
          401: problemResponse('Nobody is signed in'),
        },
      },
    },
    async (request, reply) => {
      const session = await sessionOf(request);
      if (!session.ok) {
        return sendProblem(reply, serverProblem(request, 'Unauthenticated', session.error.message));
      }
      return {
        items: seeds.map(({ name, title, description }) => ({ name, title, description })),
      };
    },
  );
}
