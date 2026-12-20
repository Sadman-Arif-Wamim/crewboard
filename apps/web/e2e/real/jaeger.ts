// How the end-to-end tests read the Compose stack's Jaeger. Jaeger 2.23 serves a trace by its ID
// under `/api`, but lists and searches only under `/api/v3`.
import type { APIRequestContext, APIResponse } from '@playwright/test';

export const jaegerUrl = `http://localhost:${process.env['CREWBOARD_JAEGER_UI_PORT'] ?? '16686'}`;

export function traceUrl(traceId: string): string {
  return `${jaegerUrl}/api/traces/${traceId}`;
}

/** Jaeger's answer for one trace; 404 until it holds a span of it. */
export function readTrace(request: APIRequestContext, traceId: string): Promise<APIResponse> {
  return request.get(traceUrl(traceId), { timeout: 5_000 });
}
