import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import {
  admitArtifact,
  attachArtifact,
  maxArtifactNameLength,
  maxArtifactsPerJob,
  parseArtifactDraft,
} from './artifact.ts';
import { aLeasedJob } from './test-support.ts';

/** A clock and IDs for the example job, the same on every run. */
function exampleDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_250 });
  return { clock, ids: createSeededIdGenerator(clock, createSeededRandom(17)) };
}

describe('parseArtifactDraft', () => {
  it('trims the name, keeps the text as it is and counts its bytes', () => {
    expect(parseArtifactDraft({ name: '  Test report ', text: ' 3 passed ✓\n' }, 100)).toEqual({
      ok: true,
      value: { name: 'Test report', text: ' 3 passed ✓\n', bytes: 14 },
    });
  });

  it('accepts text of exactly the most bytes allowed, and refuses one more or none', () => {
    const withText = (text: string) => parseArtifactDraft({ name: 'Notes', text }, 6);
    expect(withText('✓✓').ok).toBe(true);
    for (const text of ['✓✓.', '']) {
      expect(withText(text)).toEqual({
        ok: false,
        error: {
          code: 'InvalidArtifact',
          message: 'An artifact’s text must be 1 to 6 bytes.',
        },
      });
    }
  });

  it('refuses an empty, too long or multi-line name, and text that holds a NUL', () => {
    const named = (name: string) => parseArtifactDraft({ name, text: 'Example.' }, 100);
    expect(named('🦆'.repeat(maxArtifactNameLength)).ok).toBe(true);
    for (const name of [' ', 'n'.repeat(maxArtifactNameLength + 1), 'two\nlines']) {
      expect(named(name)).toEqual({
        ok: false,
        error: {
          code: 'InvalidArtifact',
          message: 'An artifact’s name must be 1 to 200 characters, without control characters.',
        },
      });
    }
    expect(parseArtifactDraft({ name: 'Notes', text: 'a\0b' }, 100)).toEqual({
      ok: false,
      error: {
        code: 'InvalidArtifact',
        message: 'An artifact must be text: it holds a NUL character.',
      },
    });
  });
});

describe('admitArtifact', () => {
  it('lets a job hold 20 artifacts, not more', () => {
    expect(admitArtifact(maxArtifactsPerJob - 1)).toEqual({ ok: true, value: undefined });
    expect(admitArtifact(maxArtifactsPerJob)).toEqual({
      ok: false,
      error: { code: 'ArtifactLimitReached', message: 'A job holds at most 20 artifacts.' },
    });
  });
});

describe('attachArtifact', () => {
  it('records the attachment by its IDs alone', () => {
    const { job, clock, ids, runIds } = aLeasedJob(exampleDeps());
    const draft = { name: 'Notes', text: 'Example.', bytes: 8 };
    const { artifact, event } = attachArtifact(job, draft, { clock, ids });
    expect(artifact).toEqual({
      ...draft,
      id: artifact.id,
      attachedAtEpochMs: clock.nowEpochMs(),
    });
    expect(event).toEqual({
      type: 'ArtifactAttached',
      version: 1,
      occurredAtEpochMs: clock.nowEpochMs(),
      payload: { ...runIds, artifactId: artifact.id },
    });
  });
});
