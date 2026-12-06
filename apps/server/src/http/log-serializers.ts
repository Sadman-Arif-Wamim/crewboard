// Type aliases, not interfaces: Fastify's serializer types expect an index signature, which only
// object type aliases satisfy implicitly.

/** What a request log line records about the request. */
export type RequestLogFields = {
  readonly method?: string;
  readonly path: string;
};

/** What a request log line records about the response. */
export type ResponseLogFields = {
  readonly statusCode: number;
};

/**
 * Logs only the method and the path. The query string can hold tokens or personal data, and the
 * client address, port and user agent are personal data, so they stay out of logs as they stay
 * out of spans.
 */
export function requestLogFields(request: {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
}): RequestLogFields {
  const url = request.url ?? '/';
  const end = url.search(/[?#]/);
  const path = end === -1 ? url : url.slice(0, end);
  return request.method === undefined ? { path } : { method: request.method, path };
}

export function responseLogFields(reply: { readonly statusCode: number }): ResponseLogFields {
  return { statusCode: reply.statusCode };
}
