// The security headers every response carries (ADR 0041).
import type { FastifyInstance } from 'fastify';

/**
 * The board loads nothing from other origins and runs no inline script or style, so `'self'`
 * covers everything it needs. The other directives do not fall back to `default-src`, so they
 * are set on their own: no `<base>` rewriting, no plugins, no framing and no form posts elsewhere.
 */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

/**
 * The headers for a server reached at `allowedOrigins`. HSTS only means something over https, so
 * it is sent when every origin is, and never for http://localhost.
 */
export function securityHeaders(
  allowedOrigins: readonly string[],
): Readonly<Record<string, string>> {
  return {
    'content-security-policy': contentSecurityPolicy,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(allowedOrigins.every((origin) => origin.startsWith('https:'))
      ? { 'strict-transport-security': 'max-age=31536000' }
      : {}),
  };
}

/** Sends them on every response. Call it before adding hooks that answer a request themselves. */
export function registerSecurityHeaders(
  app: FastifyInstance,
  headers: Readonly<Record<string, string>>,
): void {
  app.addHook('onRequest', (_request, reply, done) => {
    reply.headers(headers);
    done();
  });
}
