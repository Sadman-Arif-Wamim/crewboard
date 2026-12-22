import {
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  assertNever,
  type Clock,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { simulatedEngine } from '../engine/engine.ts';
import { parseCommitId } from '../project/repository.ts';
import { parseFencingToken, parseLeaseDuration, type FencingToken } from '../lease/lease.ts';
import {
  abandonStageJob,
  claimStageJob,
  completeStageJob,
  isOverdue,
  queueStageJob,
  releaseStageJob,
  renewStageJobLease,
  type StageJob,
} from './stage-job.ts';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const baseCommit = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));

const fixedIds = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(3),
);
const runners: readonly RunnerId[] = Array.from({ length: 3 }, () => RunnerId.generate(fixedIds));
const durationMs = parsed(parseLeaseDuration(10_000));

const anOperation = fc.oneof(
  fc.record({ kind: fc.constant('claim'), runner: fc.nat({ max: 2 }) }),
  fc.record({ kind: fc.constant('wait'), ms: fc.integer({ min: 0, max: 15_000 }) }),
  fc.record({
    kind: fc.constantFrom('renew', 'release', 'complete'),
    runner: fc.nat({ max: 2 }),
    tokenOffset: fc.integer({ min: -2, max: 1 }),
  }),
);

/** Applies one fenced write; the job after it, or undefined when it was refused. */
function writeOn(
  job: StageJob,
  clock: Clock,
  kind: 'renew' | 'release' | 'complete',
  claim: { readonly holder: RunnerId; readonly fencingToken: FencingToken },
): StageJob | undefined {
  switch (kind) {
    case 'renew': {
      const renewed = renewStageJobLease(job, clock, { ...claim, durationMs });
      return renewed.ok ? renewed.value : undefined;
    }
    case 'release': {
      const released = releaseStageJob(job, clock, { ...claim, reason: 'shutdown' });
      return released.ok ? released.value.job : undefined;
    }
    case 'complete': {
      const completed = completeStageJob(job, clock, {
        ...claim,
        result: {
          outcome: 'failed',
          reason: 'empty_change',
          message: 'The agent changed no file.',
          change: null,
          test: null,
        },
      });
      return completed.ok ? completed.value.job : undefined;
    }
    default:
      return assertNever(kind);
  }
}

describe('stage jobs under any interleaving of claims, waits and writes', () => {
  it('accept a write only with the latest token granted, which only ever goes up', () => {
    fc.assert(
      fc.property(
        fc.nat({ max: 50 }),
        fc.array(anOperation, { maxLength: 40 }),
        (startingToken, operations) => {
          const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
          const deps = { clock, ids: createSeededIdGenerator(clock, createSeededRandom(1)) };
          let job: StageJob = {
            id: StageJobId.generate(fixedIds),
            orgId: OrgId.generate(fixedIds),
            projectId: ProjectId.generate(fixedIds),
            subject: { kind: 'ticket', ticketId: TicketId.generate(fixedIds) },
            runId: RunId.generate(fixedIds),
            stage: 'build',
            role: 'builder',
            attempt: 1,
            baseCommit,
            baseRunId: null,
            queuedAtEpochMs: clock.nowEpochMs(),
            status: 'queued',
            lease: { status: 'available', fencingToken: parsed(parseFencingToken(startingToken)) },
          };
          let latestGranted: FencingToken | undefined;
          for (const operation of operations) {
            if (operation.kind === 'wait') {
              clock.advanceMs(operation.ms);
              continue;
            }
            const runner = runners[operation.runner] ?? RunnerId.generate(fixedIds);
            if (operation.kind === 'claim') {
              // A claim first ends a job whose lease ran out, and the pipeline queues its retry.
              if (isOverdue(job, clock)) {
                const { job: ended } = abandonStageJob(job, clock, 'lease_expired');
                job = queueStageJob(deps, ended, ended).job;
              }
              const claim = claimStageJob(job, deps, {
                runner,
                engine: simulatedEngine,
                durationMs,
              });
              if (claim.ok) {
                expect(claim.value.job.lease.fencingToken).toBe(
                  (latestGranted ?? startingToken) + 1,
                );
                latestGranted = claim.value.job.lease.fencingToken;
                job = claim.value.job;
              }
              continue;
            }
            const presented = parsed(
              parseFencingToken(Math.max(0, job.lease.fencingToken + operation.tokenOffset)),
            );
            const before = job;
            const next = writeOn(job, clock, operation.kind, {
              holder: runner,
              fencingToken: presented,
            });
            if (next !== undefined) {
              // Only the holder of the newest grant, before it runs out, gets a write through.
              expect(before.status).toBe('leased');
              expect(presented).toBe(latestGranted);
              if (before.status === 'leased') {
                expect(before.lease.holder).toBe(runner);
                expect(clock.nowEpochMs()).toBeLessThan(before.lease.expiresAtEpochMs);
              }
              job = next;
            }
          }
        },
      ),
    );
  });
});
