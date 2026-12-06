import type { StartedSession } from '@crewboard/domain';
// Adds `request.cookies`, `reply.setCookie` and `reply.clearCookie` to Fastify's types; server.ts
// registers the plugin itself.
import type {} from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The session cookie. The `__Host-` prefix makes browsers refuse it unless it is Secure, has no
 * Domain and has the path `/`, so no other site or subdomain can set or read it. Browsers treat
 * http://localhost as secure, so it works in local development too.
 */
export const sessionCookieName = '__Host-crewboard_session';

const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/',
} as const;

/** 32 random bytes in unpadded base64url. */
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

/** Sets the session cookie for a session that just started. It lasts as long as the session. */
export function setSessionCookie(
  reply: FastifyReply,
  started: StartedSession,
  nowEpochMs: number,
): void {
  const maxAgeSeconds = Math.floor((started.session.expiresAtEpochMs - nowEpochMs) / 1_000);
  reply.setCookie(sessionCookieName, Buffer.from(started.token).toString('base64url'), {
    ...cookieOptions,
    maxAge: maxAgeSeconds,
  });
}

/** Tells the browser to forget its session cookie. */
export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(sessionCookieName, cookieOptions);
}

/** The session token the request's cookie carries, or `undefined` if it carries none. */
export function sessionTokenOf(request: FastifyRequest): Uint8Array | undefined {
  const value = request.cookies[sessionCookieName];
  return value !== undefined && tokenPattern.test(value)
    ? new Uint8Array(Buffer.from(value, 'base64url'))
    : undefined;
}

/** Whether the request carries a session cookie at all, valid or not. */
export function hasSessionCookie(request: FastifyRequest): boolean {
  return request.cookies[sessionCookieName] !== undefined;
}
