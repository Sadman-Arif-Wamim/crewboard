import { describe, expect, it } from 'vitest';
import { upcastEvent, type EventCatalogue } from './catalogue.ts';
import exampleV1 from './golden-examples/example.member_joined/v1.json' with { type: 'json' };
import exampleV2 from './golden-examples/example.member_joined/v2.json' with { type: 'json' };
import stageJobAbandonedV1 from './golden-examples/stage_job.abandoned/v1.json' with { type: 'json' };
import agentProfileUpdatedV1 from './golden-examples/agent_profile.updated/v1.json' with { type: 'json' };
import stageJobClaimedV1 from './golden-examples/stage_job.claimed/v1.json' with { type: 'json' };
import stageJobClaimedV2 from './golden-examples/stage_job.claimed/v2.json' with { type: 'json' };
import stageJobCompletedV1 from './golden-examples/stage_job.completed/v1.json' with { type: 'json' };
import stageJobQueuedV1 from './golden-examples/stage_job.queued/v1.json' with { type: 'json' };
import stageJobReleasedV1 from './golden-examples/stage_job.released/v1.json' with { type: 'json' };
import toolCallDecidedV1 from './golden-examples/tool_call.decided/v1.json' with { type: 'json' };
import toolCallDecidedV2 from './golden-examples/tool_call.decided/v2.json' with { type: 'json' };
import { eventCatalogue } from './schemas.ts';
import { exampleCatalogue } from './test-support.ts';

// Every version that has an upcaster after it needs a golden fixture: a stored payload of that
// version, kept as JSON next to its catalogue and listed here by type and version. A fixture is
// never edited once committed, because stored events of that version never change (ADR 0010).

type GoldenFixtures = Readonly<Record<string, Readonly<Record<number, unknown>>>>;

const catalogueFixtures: GoldenFixtures = {
  'stage_job.queued': { 1: stageJobQueuedV1 },
  'agent_profile.updated': { 1: agentProfileUpdatedV1 },
  'stage_job.claimed': { 1: stageJobClaimedV1, 2: stageJobClaimedV2 },
  'stage_job.released': { 1: stageJobReleasedV1 },
  'stage_job.completed': { 1: stageJobCompletedV1 },
  'stage_job.abandoned': { 1: stageJobAbandonedV1 },
  'tool_call.decided': { 1: toolCallDecidedV1, 2: toolCallDecidedV2 },
};
const exampleFixtures: GoldenFixtures = {
  'example.member_joined': { 1: exampleV1, 2: exampleV2 },
};

function versionsNeedingFixtures(catalogue: EventCatalogue): string[] {
  return Object.entries(catalogue).flatMap(([type, versions]) =>
    Array.from(
      { length: versions.latestVersion - 1 },
      (_, index) => `${type} v${String(index + 1)}`,
    ),
  );
}

function fixturesOf(
  fixtures: GoldenFixtures,
): { type: string; version: number; payload: unknown }[] {
  return Object.entries(fixtures).flatMap(([type, byVersion]) =>
    Object.entries(byVersion).map(([version, payload]) => ({
      type,
      version: Number(version),
      payload,
    })),
  );
}

describe.each([
  ['the event catalogue', eventCatalogue, catalogueFixtures],
  ['the example catalogue', exampleCatalogue, exampleFixtures],
])('golden fixtures for %s', (_name, catalogue: EventCatalogue, fixtures) => {
  it('exist for exactly the versions that have upcasters', () => {
    const listed = fixturesOf(fixtures).map(({ type, version }) => `${type} v${String(version)}`);
    expect(listed.sort()).toEqual(versionsNeedingFixtures(catalogue).sort());
  });

  it('upcast purely to a valid payload of the latest version', () => {
    for (const stored of fixturesOf(fixtures)) {
      const name = `${stored.type} v${String(stored.version)}`;
      const original: unknown = JSON.parse(JSON.stringify(stored.payload));
      const first = upcastEvent(catalogue, stored);

      expect(first, name).toEqual(upcastEvent(catalogue, stored));
      expect(stored.payload, name).toEqual(original);
      expect(first.ok && catalogue[stored.type]?.checkLatest(first.value.payload).ok, name).toBe(
        true,
      );
    }
  });
});
