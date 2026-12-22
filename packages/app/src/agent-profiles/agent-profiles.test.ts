import { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { readAgentProfile, updateAgentProfile } from './agent-profiles.ts';
import { createInMemoryAgentProfiles } from './test-support.ts';

const { signal } = createManualCancellation();

function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(43));
  const profiles = createInMemoryAgentProfiles();
  const tracer = createRecordingTracer();
  const [orgId, updatedBy] = [OrgId.generate(ids), UserId.generate(ids)];
  const read = (of = orgId) => readAgentProfile({ reader: profiles.reader, tracer }, of, signal);
  const update = (expectedRevision: number, builder: readonly string[]) =>
    updateAgentProfile(
      { clock, store: profiles.storeFor(orgId), tracer },
      {
        orgId,
        expectedRevision,
        engines: { planner: ['sim'], builder, qa: ['sim'] },
        updatedBy,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      },
    );
  return { ids, profiles, tracer, read, update };
}

describe('the agent profile', () => {
  it('uses the simulated agent in every role until an admin edits it', async () => {
    const setup = aSetup();
    expect(await setup.read()).toEqual({
      revision: 0,
      engines: { planner: ['sim'], builder: ['sim'], qa: ['sim'] },
    });
  });

  it('keeps an admin’s edit for their organization alone, and records it', async () => {
    const setup = aSetup();
    const profile = {
      revision: 1,
      engines: { planner: ['sim'], builder: ['alt-sim', 'sim'], qa: ['sim'] },
    };
    expect(await setup.update(0, ['alt-sim', 'sim'])).toEqual({
      ok: true,
      value: { profile, eventSeq: 1 },
    });
    expect(await setup.read()).toEqual(profile);
    expect((await setup.read(OrgId.generate(setup.ids))).revision).toBe(0);
    expect(setup.profiles.events).toEqual(['AgentProfileUpdated']);
    expect(setup.tracer.spans.map((span) => span.name).slice(0, 2)).toEqual([
      'app.updateAgentProfile',
      'app.readAgentProfile',
    ]);
  });

  it('refuses invalid engines and an edit of an older revision, changing nothing', async () => {
    const setup = aSetup();
    await setup.update(0, ['alt-sim']);
    expect(await setup.update(1, [])).toMatchObject({
      ok: false,
      error: { code: 'InvalidAgentProfile' },
    });
    expect(await setup.update(0, ['sim'])).toMatchObject({
      ok: false,
      error: { code: 'AgentProfileChanged' },
    });
    expect((await setup.read()).engines.builder).toEqual(['alt-sim']);
    expect(setup.profiles.events).toHaveLength(1);
  });
});
