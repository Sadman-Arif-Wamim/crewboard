import { parseCommitId } from '@crewboard/domain';
import {
  err,
  ok,
  OrgId,
  ProjectId,
  ReviewId,
  RunId,
  StageJobId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import { createSeededRandom } from '@crewboard/kernel/testing';
import { CompleteAsyncError } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { describe, expect, it } from 'vitest';
import { ApprovedCommitMissing } from '../repositories/merge-commit.ts';
import { silentLogger } from '../test-support/temporal.ts';
import {
  createPipelineActivities,
  type AgentStageRequest,
  type MergeTicketRequest,
  type PipelineSteps,
  type TicketRef,
} from './pipeline-activities.ts';

function parsed<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) {
    throw new Error('Example value does not parse.');
  }
  return result.value;
}

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const commit = parsed(parseCommitId('3b18e512dba79e4c8300dd08aeb37f8e728b8dad'));
const jobId = parsed(StageJobId.parse(id(5)));
const ticket: TicketRef = {
  orgId: parsed(OrgId.parse(id(1))),
  projectId: parsed(ProjectId.parse(id(2))),
  ticketId: parsed(TicketId.parse(id(3))),
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
};
const stageRequest: AgentStageRequest = {
  ...ticket,
  runId: parsed(RunId.parse(id(4))),
  stage: 'build',
  role: 'build',
  base: { commit, runId: null },
  returnedBy: null,
};
const from = { status: 'Ready', runId: null } as const;
const moved = { code: 'TicketMoved', message: 'Example refusal.' } as const;
const unused = () => Promise.reject(new Error('not used'));

function activities(steps: Partial<PipelineSteps>) {
  return createPipelineActivities({
    readPipeline: unused,
    random: createSeededRandom(35),
    steps: {
      ...{ enterStage: unused, startStageAttempt: unused },
      ...{ finishTicket: unused, blockTicket: unused },
      ...{ mergeTicket: unused, giveUpMerge: unused, openReview: unused },
      readWait: unused,
      ...steps,
    },
  });
}

/** Keeps the SDK's activity log lines out of test output. */
function mockEnvironment(startToCloseTimeoutMs = 60_000): MockActivityEnvironment {
  return new MockActivityEnvironment({ startToCloseTimeoutMs }, { logger: silentLogger });
}

describe('runAgentStage', () => {
  it('leaves the activity open for the job it queued, with the attempt’s own token', async () => {
    const env = mockEnvironment();
    const tokens: Uint8Array[] = [];
    const { runAgentStage } = activities({
      startStageAttempt: ({ taskToken }) => {
        tokens.push(taskToken);
        return Promise.resolve(ok({ kind: 'queued', jobId }));
      },
    });
    await expect(env.run(runAgentStage, stageRequest)).rejects.toBeInstanceOf(CompleteAsyncError);
    expect(tokens).toEqual([env.context.info.taskToken]);
  });

  it.each([
    [{ kind: 'passed', commit } as const, { kind: 'passed', commit }],
    [{ kind: 'returned' } as const, { kind: 'returned', jobId }],
  ])('answers at once when an earlier job decided the stage', async (verdict, report) => {
    const { runAgentStage } = activities({
      startStageAttempt: () => Promise.resolve(ok({ kind: 'decided', jobId, verdict })),
    });
    await expect(mockEnvironment().run(runAgentStage, stageRequest)).resolves.toEqual(report);
  });
});

const mergeRequest: MergeTicketRequest = {
  ...{ ...ticket, from: { status: 'InReview', runId: null } },
  approved: { runId: stageRequest.runId, commit },
  approvedBy: parsed(UserId.parse(id(6))),
};

describe('mergeTicket', () => {
  it('waits while another merge holds the repository, asking again each time', async () => {
    let busy = 2;
    const attempt = () =>
      Promise.resolve(
        ok(
          busy-- > 0
            ? ({ kind: 'busy' } as const)
            : ({ kind: 'merged', mergeCommit: commit } as const),
        ),
      );
    const { mergeTicket, giveUpMerge } = activities({
      ...{ mergeTicket: attempt, giveUpMerge: attempt },
    });
    const merged = { kind: 'merged', mergeCommit: commit };
    await expect(mockEnvironment().run(mergeTicket, mergeRequest)).resolves.toEqual(merged);
    expect(busy).toBe(-1);
    busy = 1;
    const giveUp = { ...mergeRequest, reason: 'Example.' };
    await expect(mockEnvironment().run(giveUpMerge, giveUp)).resolves.toEqual(merged);
  });

  it('stops waiting when its own time is up, which Temporal does not signal', async () => {
    const env = mockEnvironment(300);
    const { mergeTicket } = activities({
      mergeTicket: () => Promise.resolve(ok({ kind: 'busy' })),
    });
    await expect(env.run(mergeTicket, mergeRequest)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not retry when the approved commit is gone', async () => {
    const { mergeTicket } = activities({
      mergeTicket: () => Promise.reject(new ApprovedCommitMissing()),
    });
    await expect(mockEnvironment().run(mergeTicket, mergeRequest)).rejects.toMatchObject({
      ...{ type: 'ApprovedCommitMissing', nonRetryable: true },
    });
  });
});

describe('runAgentStage, after a person asked for changes', () => {
  it('names the review, so the attempt’s agent gets the person’s comment', async () => {
    const sent: unknown[] = [];
    const reviewId = parsed(ReviewId.parse(id(7)));
    const { runAgentStage } = activities({
      startStageAttempt: (request) => {
        sent.push(request);
        return Promise.resolve(ok({ kind: 'queued', jobId }));
      },
    });
    await expect(
      mockEnvironment().run(runAgentStage, { ...stageRequest, changesRequestedIn: reviewId }),
    ).rejects.toBeInstanceOf(CompleteAsyncError);
    expect(sent).toEqual([expect.objectContaining({ changesRequestedIn: reviewId })]);
  });
});

describe('every step', () => {
  it('fails a refusal as non-retryable, typed with its code', async () => {
    const refuse = () => Promise.resolve(err(moved));
    const refusing = activities({
      enterStage: refuse,
      startStageAttempt: refuse,
      finishTicket: refuse,
      blockTicket: refuse,
      mergeTicket: refuse,
      giveUpMerge: refuse,
      openReview: refuse,
    });
    const approvedBy = parsed(UserId.parse(id(6)));
    const env = mockEnvironment();
    for (const attempt of [
      env.run(refusing.enterTicketStage, { ...ticket, from, role: 'build', sentBack: false }),
      env.run(refusing.runAgentStage, stageRequest),
      env.run(refusing.finishTicket, { ...ticket, from, approvedBy }),
      env.run(refusing.blockTicket, { ...ticket, reason: 'Example.' }),
      env.run(refusing.mergeTicket, mergeRequest),
      env.run(refusing.giveUpMerge, { ...mergeRequest, reason: 'Example.' }),
      env.run(refusing.openReview, {
        ...{ ...ticket, reviewId: parsed(ReviewId.parse(id(7))), stage: 'review' },
        ...{ runId: null, commit, baseCommit: commit },
      }),
    ]) {
      await expect(attempt).rejects.toMatchObject({ type: 'TicketMoved', nonRetryable: true });
    }
  });

  it('lets a fault through as it is, for Temporal to retry', async () => {
    const fault = new Error('example database failure');
    const { enterTicketStage } = activities({ enterStage: () => Promise.reject(fault) });
    const request = { ...ticket, from, role: 'build', sentBack: false } as const;
    await expect(mockEnvironment().run(enterTicketStage, request)).rejects.toBe(fault);
  });
});
