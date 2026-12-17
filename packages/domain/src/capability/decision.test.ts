import { err, ok } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { aLeasedJob } from '../stage-job/test-support.ts';
import { agentTools, capabilityFor, parseCapabilityLifetime } from './capability.ts';
import { toolCallDecided } from './decision.ts';

function aCapability() {
  const { job, clock, runIds } = aLeasedJob(exampleDeps());
  const lifetimeMs = parseCapabilityLifetime(60_000);
  if (!lifetimeMs.ok) {
    throw new Error('Expected a valid lifetime.');
  }
  const capability = capabilityFor(job, clock, { tools: agentTools, lifetimeMs: lifetimeMs.value });
  return { capability, clock, runIds };
}

/** A clock and IDs for the example job, the same on every run. */
function exampleDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_250 });
  return { clock, ids: createSeededIdGenerator(clock, createSeededRandom(17)) };
}

describe('toolCallDecided', () => {
  it('records an allowed call by its tool and the run’s IDs', () => {
    const { capability, clock, runIds } = aCapability();
    expect(toolCallDecided(capability, 'get_ticket', ok('anything'), clock)).toEqual({
      type: 'ToolCallDecided',
      version: 1,
      occurredAtEpochMs: clock.nowEpochMs(),
      payload: { ...runIds, tool: 'get_ticket', decision: 'allowed', reason: null },
    });
  });

  it.each([
    ['CapabilityExpired', 'capability_expired'],
    ['ToolNotAllowed', 'tool_not_allowed'],
    ['WrongTicket', 'wrong_ticket'],
    ['StaleCapability', 'stale_capability'],
  ] as const)('records a refusal with %s as %s', (code, reason) => {
    const { capability, clock, runIds } = aCapability();
    const refused = err({ code, message: 'Example.' });
    expect(toolCallDecided(capability, 'post_progress', refused, clock).payload).toEqual({
      ...runIds,
      tool: 'post_progress',
      decision: 'refused',
      reason,
    });
  });

  it('records a lease that ran out without its time', () => {
    const { capability, clock } = aCapability();
    const refused = err({
      code: 'LeaseExpired',
      message: 'Example.',
      expiresAtEpochMs: 1,
    } as const);
    expect(toolCallDecided(capability, 'get_ticket', refused, clock).payload).toMatchObject({
      decision: 'refused',
      reason: 'lease_expired',
    });
  });
});
