import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { Socket } from 'node:net';
import type {
  ConnectionError,
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import {
  errorResponses,
  httpProblem,
  problemContentType,
  RetryLater,
  sendProblem,
  serverProblem,
  type Problem,
} from './problems.ts';
import { RateLimited } from './rate-limit.ts';
import { ClientDisconnected, RequestTimedOut } from './request-signal.ts';
import { UploadRefused } from './streamed-upload.ts';

// Every error response is a problem response (RFC 9457), including the ones Fastify would
// otherwise write itself. Each path that bypasses the error handler is covered here.

/** The status to send for an error Fastify or a plugin raised, which may carry its own. */
function statusOf(error: FastifyError): number {
  const status = error.statusCode;
  return status !== undefined && status >= 400 && status <= 599 ? status : 500;
}

function errorProblem(error: FastifyError, request: FastifyRequest): Problem {
  const status = statusOf(error);
  // A client error's message is Fastify's own, written for the client; a server error's is not.
  return status < 500
    ? httpProblem(request, status, error.message)
    : httpProblem(request, status, 'An unexpected error occurred.');
}

/**
 * Turns every thrown error, unknown route and request during shutdown into a problem
 * response, and declares those responses on every route. Call it before adding routes.
 * Expected domain failures never arrive here: routes return them as values through
 * `sendResult`.
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const declared = route.schema?.response;
    route.schema = {
      ...route.schema,
      response: {
        ...errorResponses,
        ...(typeof declared === 'object' && declared !== null ? declared : {}),
      },
    };
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ClientDisconnected) {
      // Nobody is left to answer, so nothing is written. A write rolled back with its
      // idempotency record, and the client retries it with the same key.
      request.log.info('the client disconnected before the response');
      reply.hijack();
      return reply;
    }
    if (error instanceof RetryLater) {
      return sendProblem(
        reply.header('retry-after', error.retryAfterSeconds),
        serverProblem(request, error.code, error.message),
      );
    }
    if (error instanceof UploadRefused) {
      return sendProblem(reply, serverProblem(request, error.problemCode, error.message));
    }
    if (error instanceof RateLimited) {
      return sendProblem(
        reply.header('retry-after', error.retryAfterSeconds),
        serverProblem(request, 'TooManyRequests', error.message),
      );
    }
    if (error instanceof RequestTimedOut) {
      request.log.warn('the request timed out');
      return sendProblem(reply, httpProblem(request, 503, 'The request took too long. Retry it.'));
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      return sendProblem(reply, {
        ...httpProblem(request, 400, 'The request does not match the schema.'),
        errors: error.validation.map((issue) => ({
          path: issue.instancePath,
          message: issue.message,
        })),
      });
    }
    if (statusOf(error) >= 500) {
      // A bug or an infrastructure fault: log it here, once, and expose nothing about it.
      request.log.error({ err: error }, 'unhandled error');
    }
    return sendProblem(reply, errorProblem(error, request));
  });

  app.setNotFoundHandler((request, reply) =>
    sendProblem(reply, httpProblem(request, 404, 'No route matches this method and path.')),
  );

  // Replaces Fastify's own 503 while closing (`return503OnClosing: false` in server.ts):
  // requests that still arrive during the drain get a problem and are told to reconnect.
  let closing = false;
  app.addHook('preClose', (done) => {
    closing = true;
    done();
  });
  app.addHook('onRequest', (request, reply, done) => {
    if (!closing) {
      done();
      return;
    }
    reply.header('connection', 'close');
    sendProblem(reply, httpProblem(request, 503, 'The server is shutting down.'));
  });
}

/**
 * For the `frameworkErrors` option: errors Fastify finds before routing, such as a URL that
 * cannot be decoded.
 */
export function frameworkErrorHandler(headers: Readonly<Record<string, string>>) {
  return (error: FastifyError, request: FastifyRequest, reply: FastifyReply): void => {
    if (statusOf(error) >= 500) {
      request.log.error({ err: error }, 'unhandled error');
    }
    // No hook runs for these, so their headers are set here.
    sendProblem(reply.headers(headers), errorProblem(error, request));
  };
}

/**
 * For the `clientErrorHandler` option: requests Node.js cannot parse, which never become a
 * Fastify request, so the problem has no `instance` and a request ID of its own.
 */
export function clientErrorHandler(
  this: FastifyInstance,
  error: ConnectionError,
  socket: Socket,
): void {
  // The client went away, so there is nobody to answer.
  if (error.code === 'ECONNRESET' || socket.destroyed) {
    return;
  }
  const status =
    error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
      ? 408
      : error.code === 'HPE_HEADER_OVERFLOW'
        ? 431
        : 400;
  const title = STATUS_CODES[status] ?? 'Error';
  const problem: Problem = {
    type: 'about:blank',
    title,
    status,
    detail: 'The request could not be read.',
    request_id: randomUUID(),
  };
  this.log.debug({ err: error, request_id: problem.request_id }, 'unreadable request');
  if (socket.writable) {
    const body = JSON.stringify(problem);
    socket.write(
      `HTTP/1.1 ${String(status)} ${title}\r\n` +
        `Content-Type: ${problemContentType}\r\n` +
        `Content-Length: ${String(Buffer.byteLength(body))}\r\n` +
        `X-Request-Id: ${problem.request_id}\r\n` +
        `Connection: close\r\n\r\n${body}`,
    );
  }
  socket.destroy(error);
}
