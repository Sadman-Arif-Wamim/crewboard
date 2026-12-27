import type { StaleSummary } from '@crewboard/db';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { sweepSummaries, type SummarySweepDeps } from './summary-starter.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(5),
);
const projects: readonly StaleSummary[] = Array.from({ length: 5 }, () => ({
  orgId: OrgId.generate(ids),
  projectId: ProjectId.generate(ids),
})).toSorted((a, b) => (a.projectId < b.projectId ? -1 : 1));
const never = new AbortController().signal;

/** Pages of two, as the database answers them. */
const stalePage: SummarySweepDeps['stalePage'] = (afterId) =>
  Promise.resolve(
    projects.filter(({ projectId }) => afterId === undefined || projectId > afterId).slice(0, 2),
  );

describe('sweepSummaries', () => {
  it('goes through every page, one project at a time', async () => {
    const made: ProjectId[] = [];
    let running = 0;
    const makeOne = async ({ projectId }: StaleSummary) => {
      running += 1;
      expect(running).toBe(1);
      await Promise.resolve();
      made.push(projectId);
      running -= 1;
    };
    expect(await sweepSummaries({ stalePage, makeOne }, never)).toBe(5);
    expect(made).toEqual(projects.map(({ projectId }) => projectId));
  });

  it('goes on after a project that fails, and after one that takes too long', async () => {
    const seen: ProjectId[] = [];
    const makeOne = ({ projectId }: StaleSummary, signal: AbortSignal) => {
      seen.push(projectId);
      return seen.length === 1
        ? Promise.reject(new Error('Example failure.'))
        : new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(signal.reason as Error);
            });
          });
    };
    expect(await sweepSummaries({ stalePage, makeOne, waitMs: 5 }, never)).toBe(5);
    expect(seen).toHaveLength(5);
  });

  it('stops with the worker', async () => {
    const stopping = new AbortController();
    const seen: ProjectId[] = [];
    const makeOne = ({ projectId }: StaleSummary) => {
      seen.push(projectId);
      stopping.abort();
      return Promise.resolve();
    };
    await expect(sweepSummaries({ stalePage, makeOne }, stopping.signal)).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });
});
