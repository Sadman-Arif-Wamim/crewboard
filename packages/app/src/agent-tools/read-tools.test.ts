import { TicketId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { listAgentDependencies, readAgentTicket } from './read-tools.ts';
import { anAgentRun } from './test-support.ts';

const signal = createManualCancellation().signal;

async function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(29));
  const run = await anAgentRun({ clock, ids });
  const tracer = createRecordingTracer();
  const deps = { ...run, clock, tracer, jobs: run.jobs.reader, log: run.tools.log };
  const call = (ticketId?: TicketId) => ({
    capability: run.capability,
    traceId: run.traceId,
    ticketId,
  });
  const decisions = () => run.tools.events.map(({ event }) => event.payload);
  return { clock, ids, run, tracer, deps, call, decisions };
}

describe('readAgentTicket', () => {
  it('answers the run’s own ticket and records that it was allowed', async () => {
    const { run, deps, call, tracer } = await aSetup();
    expect(await readAgentTicket(deps, call(), signal)).toMatchObject({
      ok: true,
      value: { ticket: run.ticket, blockerIds: [run.blocker.id] },
    });
    expect((await readAgentTicket(deps, call(run.ticket.id), signal)).ok).toBe(true);
    expect(run.tools.events[0]).toMatchObject({
      traceId: run.traceId,
      event: {
        type: 'ToolCallDecided',
        payload: {
          runId: run.job.runId,
          jobId: run.job.id,
          tool: 'get_ticket',
          decision: 'allowed',
        },
      },
    });
    expect(tracer.spans.map((span) => span.name)).toEqual([
      'app.readAgentTicket',
      'app.readAgentTicket',
    ]);
  });

  it('refuses another ticket of the project, recording why against the run’s own', async () => {
    const { run, deps, call, decisions } = await aSetup();
    expect(await readAgentTicket(deps, call(run.blocker.id), signal)).toMatchObject({
      error: { code: 'WrongTicket' },
    });
    expect(decisions()).toMatchObject([
      {
        subject: { kind: 'ticket', ticketId: run.ticket.id },
        decision: 'refused',
        reason: 'wrong_ticket',
      },
    ]);
  });

  it('refuses a capability whose lease ran out, whose job was abandoned, or that expired', async () => {
    const { run, deps, call, decisions, clock } = await aSetup();
    clock.advanceMs(30_000);
    expect(await readAgentTicket(deps, call(), signal)).toMatchObject({
      error: { code: 'LeaseExpired' },
    });
    await run.abandon();
    expect(await readAgentTicket(deps, call(), signal)).toMatchObject({
      error: { code: 'StaleCapability' },
    });
    clock.advanceMs(570_000);
    expect(await readAgentTicket(deps, call(), signal)).toMatchObject({
      error: { code: 'CapabilityExpired' },
    });
    expect(decisions().map((payload) => 'reason' in payload && payload.reason)).toEqual([
      'lease_expired',
      'stale_capability',
      'capability_expired',
    ]);
  });

  it('reads nothing for the agent when the decision cannot be recorded', async () => {
    const { deps, call } = await aSetup();
    let reads = 0;
    const failing = {
      ...deps,
      log: { record: () => Promise.reject(new Error('The database is down.')) },
      tickets: {
        ...deps.tickets,
        get: (...args: Parameters<typeof deps.tickets.get>) => {
          reads += 1;
          return deps.tickets.get(...args);
        },
      },
    };
    await expect(readAgentTicket(failing, call(), signal)).rejects.toThrow('The database is down.');
    expect(reads).toBe(0);
  });
});

describe('listAgentDependencies', () => {
  it('answers the tickets the run’s ticket waits for, with their status', async () => {
    const { run, deps, call, decisions, tracer } = await aSetup();
    const { id, key, title, lane, status } = run.blocker;
    expect(await listAgentDependencies(deps, call(), signal)).toEqual({
      ok: true,
      value: [{ id, key, title, lane, status }],
    });
    expect(decisions()).toMatchObject([{ tool: 'list_dependencies', decision: 'allowed' }]);
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.listAgentDependencies']);
  });

  it('refuses a ticket that is not the run’s, even one that does not exist', async () => {
    const { ids, deps, call, decisions } = await aSetup();
    expect(await listAgentDependencies(deps, call(TicketId.generate(ids)), signal)).toMatchObject({
      error: { code: 'WrongTicket' },
    });
    expect(decisions()).toMatchObject([{ tool: 'list_dependencies', reason: 'wrong_ticket' }]);
  });
});
