import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Why a request's signal aborted: it ran longer than the configured request timeout. */
export class RequestTimedOut extends Error {
  override readonly name = 'RequestTimedOut';
}

/** Why a request's signal aborted: the client closed the connection before the response. */
export class ClientDisconnected extends Error {
  override readonly name = 'ClientDisconnected';
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * The route streams its response for as long as the client stays, as the live feed does. Its
     * signal never times out, so the route bounds each of its own I/O calls instead.
     */
    readonly streaming?: boolean;
  }
}

const signals = new WeakMap<FastifyRequest, AbortSignal>();

export interface RequestSignalOptions {
  /** How long a request may run before its signal aborts. */
  readonly timeoutMs: number;
}

/**
 * Gives every request one `AbortSignal`, which aborts when the request runs past `timeoutMs`
 * (unless its route is `streaming`) or the client disconnects, with a `RequestTimedOut` or `ClientDisconnected` reason. Every I/O call
 * a request makes takes this signal. Aborting is cooperative: it stops I/O, not computation.
 *
 * Fastify's own `request.signal` is not used: it listens for the request's `close` event, which
 * Node.js emits as soon as the body has been read, so it aborts every request that has a body.
 */
export function registerRequestSignal(app: FastifyInstance, options: RequestSignalOptions): void {
  app.addHook('onRequest', async (request, reply) => {
    const controller = new AbortController();
    const timer =
      request.routeOptions.config.streaming === true
        ? undefined
        : setTimeout(() => {
            controller.abort(
              new RequestTimedOut(`The request ran longer than ${String(options.timeoutMs)} ms.`),
            );
          }, options.timeoutMs);
    // The response closes once it is sent, or earlier when the connection goes away. A response
    // already ended has been answered, even if the client left before receiving all of it.
    reply.raw.once('close', () => {
      clearTimeout(timer);
      if (!reply.raw.writableEnded) {
        controller.abort(new ClientDisconnected('The client disconnected before the response.'));
      }
    });
    signals.set(request, controller.signal);
  });
}

/** The request's signal, from `registerRequestSignal`. */
export function requestSignalOf(request: FastifyRequest): AbortSignal {
  const signal = signals.get(request);
  if (signal === undefined) {
    throw new Error('A request has no signal: registerRequestSignal was not called.');
  }
  return signal;
}
