import { parseCommitId } from '@crewboard/domain';
import { err, ok, OrgId, ProjectId, RunId, StageJobId, TicketId, UserId } from '@crewboard/kernel';
import { CompleteAsyncError } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../test-support/temporal.ts';
import {
  createPipelineActivities,
  type AgentStageRequest,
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
    steps: {
      ...{ enterStage: unused, startStageAttempt: unused },
      ...{ finishTicket: unused, blockTicket: unused },
      ...steps,
    },
  });
}

/** Keeps the SDK's activity log lines out of test output. */
function mockEnvironment(): MockActivityEnvironment {
  return new MockActivityEnvironment(undefined, { logger: silentLogger });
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

describe('every step', () => {
  it('fails a refusal as non-retryable, typed with its code', async () => {
    const refuse = () => Promise.resolve(err(moved));
    const { enterTicketStage, runAgentStage, finishTicket, blockTicket } = activities({
      enterStage: refuse,
      startStageAttempt: refuse,
      finishTicket: refuse,
      blockTicket: refuse,
    });
    const approvedBy = parsed(UserId.parse(id(6)));
    const env = mockEnvironment();
    for (const attempt of [
      env.run(enterTicketStage, { ...ticket, from, role: 'build', sentBack: false }),
      env.run(runAgentStage, stageRequest),
      env.run(finishTicket, { ...ticket, from, approvedBy }),
      env.run(blockTicket, { ...ticket, reason: 'Example.' }),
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
