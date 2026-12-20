import type { FastifyReply } from 'fastify';

/**
 * Moves the headers set on the reply, the security headers and request ID among them, to the raw
 * response. A stream hijacks its reply, which would otherwise send none of them.
 */
export function copyHeaders(reply: FastifyReply): void {
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) {
      reply.raw.setHeader(name, value);
    }
  }
}
