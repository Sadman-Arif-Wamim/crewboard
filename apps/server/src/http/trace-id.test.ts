import { describe, expect, it } from 'vitest';
import { currentTraceId } from './trace-id.ts';

describe('currentTraceId', () => {
  it('makes a new valid trace ID for each call outside a span, as with telemetry off', () => {
    const first = currentTraceId();
    const second = currentTraceId();

    // What the event store requires: 32 lowercase hex digits, not all zero.
    expect(first).toMatch(/^(?!0{32})[0-9a-f]{32}$/);
    expect(second).toMatch(/^(?!0{32})[0-9a-f]{32}$/);
    expect(second).not.toBe(first);
  });
});
