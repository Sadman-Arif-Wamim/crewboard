import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { httpProblem, problemResponse, sendProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';

/** How long `/readyz` waits for the database before reporting it unreachable. */
export const readinessTimeoutMs = 2_000;

export interface HealthDeps {
  /** Resolves if the database answers; rejects otherwise or when `signal` aborts. */
  readonly checkDatabase: (signal: AbortSignal) => Promise<void>;
}

const okSchema = z.object({ status: z.literal('ok') });

export function registerHealthRoutes(app: FastifyInstance, deps: HealthDeps): void {
  const routes = app.withTypeProvider<ZodTypeProvider>();

  routes.get(
    '/healthz',
    {
      schema: {
        summary: 'Reports that the process is up',
        tags: ['health'],
        response: { 200: okSchema },
      },
    },
    () => ({ status: 'ok' as const }),
  );

  routes.get(
    '/readyz',
    {
      schema: {
        summary: 'Reports whether the server can reach its database',
        tags: ['health'],
        response: { 200: okSchema, 503: problemResponse('The database is not reachable') },
      },
    },
    async (request, reply) => {
      try {
        await deps.checkDatabase(
          AbortSignal.any([requestSignalOf(request), AbortSignal.timeout(readinessTimeoutMs)]),
        );
        return { status: 'ok' as const };
      } catch (error) {
        request.log.warn({ err: error }, 'database is not reachable');
        return sendProblem(reply, httpProblem(request, 503, 'The database is not reachable.'));
      }
    },
  );
}
