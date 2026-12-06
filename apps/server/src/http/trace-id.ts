import { randomBytes } from 'node:crypto';
import { traceLogFields } from '@crewboard/telemetry';

/**
 * The W3C trace ID of the active span, to record on events. Outside a span, such as with
 * telemetry off, a new random one, so every event still names the request that caused it.
 */
export function currentTraceId(): string {
  return traceLogFields().trace_id ?? randomBytes(16).toString('hex');
}
