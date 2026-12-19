import { describe, expect, it } from 'vitest';
import { requestAttributes } from './tracing.ts';

describe('requestAttributes', () => {
  it('takes the IDs an activity’s request names, and nothing else of it', () => {
    expect(
      requestAttributes({
        ticketId: 'example-ticket',
        runId: 'example-run',
        notes: 'agent wrote this',
        briefId: undefined,
      }),
    ).toEqual({ 'crewboard.ticket.id': 'example-ticket', 'crewboard.run.id': 'example-run' });
    expect(requestAttributes({ briefId: 'example-brief' })).toEqual({
      'crewboard.brief.id': 'example-brief',
    });
    expect(requestAttributes(undefined)).toEqual({});
  });
});
