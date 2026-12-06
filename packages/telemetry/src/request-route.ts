import { context } from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';

/**
 * Records the route template that matched the current HTTP request, such as `/tickets/:id`.
 * The HTTP instrumentation then names the request's span after it (`GET /tickets/:id`) and sets
 * `http.route`. Outside a traced request it does nothing.
 */
export function recordRequestRoute(route: string): void {
  const metadata = getRPCMetadata(context.active());
  if (metadata?.type === RPCType.HTTP) {
    metadata.route = route;
  }
}
