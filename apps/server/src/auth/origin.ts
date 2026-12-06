import type { FastifyInstance } from 'fastify';
import { isWriteMethod } from '../http/idempotency.ts';
import { sendProblem, serverProblem } from '../http/problems.ts';
import { hasSessionCookie } from './cookies.ts';
import { isPreAuthWrite } from './pre-auth-route.ts';

/**
 * Refuses browser write requests that do not come from an allowed origin, on top of the session
 * cookie's SameSite=Strict. A write is refused when it sends an `Origin` that is not allowed, or
 * sends none while it carries the session cookie or is a sign-in request, which browsers always
 * send with an `Origin`. Writes from the SDK outside a browser send neither and pass. Call it
 * after registering the cookie plugin and before adding routes.
 */
export function registerOriginCheck(app: FastifyInstance, allowedOrigins: readonly string[]): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!isWriteMethod(request.method)) {
      return undefined;
    }
    const origin = request.headers.origin;
    const allowed = origin !== undefined && allowedOrigins.includes(origin);
    const mustSendOrigin = hasSessionCookie(request) || isPreAuthWrite(request);
    if (allowed || (origin === undefined && !mustSendOrigin)) {
      return undefined;
    }
    request.log.info(
      { has_origin: origin !== undefined },
      'refused a write from a disallowed origin',
    );
    return sendProblem(
      reply,
      serverProblem(
        request,
        'OriginNotAllowed',
        origin === undefined
          ? 'Browser write requests must send an Origin header.'
          : 'Write requests are not allowed from this Origin.',
      ),
    );
  });
}
