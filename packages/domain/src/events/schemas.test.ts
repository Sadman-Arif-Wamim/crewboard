import { describe, expect, it } from 'vitest';
import { checkNewEvent } from './catalogue.ts';
import { eventCatalogue } from './schemas.ts';

const orgId = '01936d8a-0000-7000-8000-000000000001';
const userId = '01936d8a-0000-7000-8000-000000000002';
const projectId = '01936d8a-0000-7000-8000-000000000003';
const ticketId = '01936d8a-0000-7000-8000-000000000004';
const blockerId = '01936d8a-0000-7000-8000-000000000005';
const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';
const runnerId = '01936d8a-0000-7000-8000-000000000006';
const stageJob = {
  org_id: orgId,
  project_id: projectId,
  ticket_id: ticketId,
  run_id: '01936d8a-0000-7000-8000-000000000007',
  job_id: '01936d8a-0000-7000-8000-000000000008',
  stage: 'build',
  attempt: 1,
  runner_id: runnerId,
  fencing_token: 3,
};

const ticket = { org_id: orgId, project_id: projectId, ticket_id: ticketId };
const ticketRun = { ...ticket, run_id: stageJob.run_id };
const stageAttempt = {
  ...ticketRun,
  job_id: stageJob.job_id,
  stage: stageJob.stage,
  attempt: stageJob.attempt,
};
const abandoned = { ...stageAttempt, fencing_token: 0, reason: 'lease_expired' };

const merged = { ...ticketRun, approved_commit: commit, merge_commit: 'c0ffee'.padEnd(40, '0') };

const agent = {
  org_id: orgId,
  project_id: projectId,
  ticket_id: ticketId,
  run_id: stageJob.run_id,
  job_id: stageJob.job_id,
  fencing_token: 3,
};
const decided = { ...agent, tool: 'get_ticket', decision: 'refused', reason: 'wrong_ticket' };
const attached = { ...agent, artifact_id: '01936d8a-0000-7000-8000-000000000009' };
const review = { ...ticket, review_id: '01936d8a-0000-7000-8000-00000000000a' };
const opened = { ...review, run_id: stageJob.run_id, commit };
const reviewDecided = { ...review, commit, decision: 'approved', decided_by: userId };

// The payloads the identity store writes at sign-up, the project store at creation, the
// repository store when a project's repository is ready, and the ticket store at creation and
// when a ticket's blockers change, the runner store when a runner is paired or revoked, and the
// stage job store when a runner claims, releases or completes a job, and what an agent's tool
// calls record.
const valid = [
  ['organization.created', { org_id: orgId, created_by: userId }],
  ['member.added', { org_id: orgId, user_id: userId, role: 'owner' }],
  ['member.added', { org_id: orgId, user_id: userId, role: 'admin' }],
  ['member.added', { org_id: orgId, user_id: userId, role: 'member' }],
  ['project.created', { org_id: orgId, project_id: projectId, created_by: userId }],
  ['repository.ready', { org_id: orgId, project_id: projectId, initial_commit: commit }],
  [
    'ticket.created',
    { org_id: orgId, project_id: projectId, ticket_id: ticketId, created_by: userId },
  ],
  ...(['ticket.blocker_added', 'ticket.blocker_removed'] as const).map(
    (type) =>
      [
        type,
        {
          org_id: orgId,
          project_id: projectId,
          ticket_id: ticketId,
          blocker_id: blockerId,
          changed_by: userId,
        },
      ] as const,
  ),
  ['runner.paired', { org_id: orgId, runner_id: runnerId, approved_by: userId }],
  ['runner.revoked', { org_id: orgId, runner_id: runnerId, revoked_by: userId }],
  ...(
    [
      'ticket.marked_ready',
      'ticket.passed_qa',
      'ticket.submitted_for_review',
      'ticket.unblocked',
      'ticket.done',
    ] as const
  ).map((type) => [type, ticket] as const),
  ...(
    [
      'ticket.started',
      'ticket.submitted_for_qa',
      'ticket.failed_qa',
      'ticket.work_resumed',
      'ticket.changes_requested',
      'ticket.merge_conflicted',
    ] as const
  ).map((type) => [type, ticketRun] as const),
  ['ticket.approved', { ...ticket, approved_by: userId }],
  ['ticket.blocked', { ...ticket, from: 'InQa' }],
  ['ticket.merged', merged],
  ['ticket.review_opened', opened],
  ['ticket.review_opened', { ...opened, run_id: null }],
  ['ticket.review_decided', reviewDecided],
  ['ticket.review_decided', { ...reviewDecided, decision: 'changes_requested' }],
  ['ticket.review_closed', review],
  ['stage_job.queued', stageAttempt],
  ['stage_job.abandoned', abandoned],
  ['stage_job.abandoned', { ...abandoned, reason: 'superseded' }],
  ['stage_job.claimed', stageJob],
  ['stage_job.released', { ...stageJob, reason: 'shutdown' }],
  ['stage_job.released', { ...stageJob, reason: 'runner_error' }],
  ['stage_job.completed', { ...stageJob, outcome: 'succeeded' }],
  ['stage_job.completed', { ...stageJob, outcome: 'failed' }],
  ['tool_call.decided', decided],
  ['tool_call.decided', { ...decided, decision: 'allowed', reason: null }],
  ['artifact.attached', attached],
  ['review.requested', agent],
] as const;

describe('the catalogue event types', () => {
  it.each(valid)('accept a %s payload at version 1', (type, payload) => {
    expect(checkNewEvent(eventCatalogue, { type, version: 1, payload }).ok).toBe(true);
  });

  it.each([
    ['organization.created', { org_id: 'not-an-id', created_by: userId }, 'payload.org_id'],
    [
      'organization.created',
      { org_id: orgId, created_by: orgId.toUpperCase() },
      'payload.created_by',
    ],
    ['member.added', { org_id: orgId, user_id: userId, role: 'guest' }, 'payload.role'],
    ['member.added', { org_id: orgId, user_id: userId }, 'payload.role'],
    ['member.added', { org_id: orgId, user_id: userId, role: 'owner', name: 'Example' }, 'payload'],
    ['project.created', { org_id: orgId, created_by: userId }, 'payload.project_id'],
    [
      'project.created',
      { org_id: orgId, project_id: projectId, created_by: userId, key: 'CREW' },
      'payload',
    ],
    [
      'repository.ready',
      { org_id: orgId, project_id: projectId, initial_commit: commit.toUpperCase() },
      'payload.initial_commit',
    ],
    [
      'repository.ready',
      { org_id: orgId, project_id: projectId, initial_commit: commit.slice(1) },
      'payload.initial_commit',
    ],
    [
      'repository.ready',
      { org_id: orgId, project_id: projectId, initial_commit: 40 },
      'payload.initial_commit',
    ],
    [
      'repository.ready',
      { org_id: orgId, project_id: projectId, initial_commit: commit, seed: 'node-starter' },
      'payload',
    ],
    [
      'ticket.created',
      { org_id: orgId, project_id: projectId, created_by: userId },
      'payload.ticket_id',
    ],
    [
      'ticket.created',
      { org_id: orgId, project_id: projectId, ticket_id: projectId.slice(1), created_by: userId },
      'payload.ticket_id',
    ],
    [
      'ticket.created',
      {
        org_id: orgId,
        project_id: projectId,
        ticket_id: ticketId,
        created_by: userId,
        title: 'Add a health endpoint',
      },
      'payload',
    ],
    [
      'ticket.blocker_added',
      { org_id: orgId, project_id: projectId, ticket_id: ticketId, changed_by: userId },
      'payload.blocker_id',
    ],
    [
      'ticket.blocker_removed',
      {
        org_id: orgId,
        project_id: projectId,
        ticket_id: ticketId,
        blocker_id: 'not-an-id',
        changed_by: userId,
      },
      'payload.blocker_id',
    ],
    ['runner.paired', { org_id: orgId, runner_id: runnerId }, 'payload.approved_by'],
    [
      'runner.paired',
      { org_id: orgId, runner_id: runnerId, approved_by: userId, name: 'build-box' },
      'payload',
    ],
    [
      'runner.revoked',
      { org_id: orgId, runner_id: 'not-an-id', revoked_by: userId },
      'payload.runner_id',
    ],
    ['ticket.started', ticket, 'payload.run_id'],
    ['ticket.passed_qa', ticketRun, 'payload'],
    ['ticket.approved', ticket, 'payload.approved_by'],
    ['ticket.done', ticketRun, 'payload'],
    ['ticket.merged', ticketRun, 'payload.approved_commit'],
    ['ticket.merged', { ...merged, merge_commit: 'main' }, 'payload.merge_commit'],
    ['ticket.merge_conflicted', { ...ticketRun, summary: 'a.txt' }, 'payload'],
    ['ticket.blocked', { ...ticket, from: 'in_qa' }, 'payload.from'],
    ['ticket.blocked', { ...ticket, from: 'InQa', reason: 'Tests fail' }, 'payload'],
    ['ticket.review_opened', review, 'payload.run_id'],
    ['ticket.review_opened', { ...opened, commit: 'HEAD' }, 'payload.commit'],
    ['ticket.review_decided', { ...reviewDecided, decision: 'maybe' }, 'payload.decision'],
    ['ticket.review_decided', { ...reviewDecided, comment: 'Rename it.' }, 'payload'],
    ['ticket.review_closed', ticket, 'payload.review_id'],
    ['stage_job.queued', stageJob, 'payload'],
    ['stage_job.abandoned', { ...abandoned, fencing_token: -1 }, 'payload.fencing_token'],
    ['stage_job.abandoned', { ...abandoned, reason: 'bored' }, 'payload.reason'],
    ['stage_job.claimed', { ...stageJob, stage: 'Build' }, 'payload.stage'],
    ['stage_job.claimed', { ...stageJob, stage: 'build stage' }, 'payload.stage'],
    ['stage_job.claimed', { ...stageJob, attempt: 0 }, 'payload.attempt'],
    ['stage_job.claimed', { ...stageJob, fencing_token: 0 }, 'payload.fencing_token'],
    ['stage_job.claimed', { ...stageJob, job_id: 'not-an-id' }, 'payload.job_id'],
    ['stage_job.released', stageJob, 'payload.reason'],
    ['stage_job.released', { ...stageJob, reason: 'tired' }, 'payload.reason'],
    ['stage_job.completed', { ...stageJob, outcome: 'passed' }, 'payload.outcome'],
    ['stage_job.completed', { ...stageJob, outcome: 'failed', title: 'x' }, 'payload'],
    ['tool_call.decided', { ...decided, tool: 'delete_everything' }, 'payload.tool'],
    ['tool_call.decided', { ...decided, reason: 'because' }, 'payload.reason'],
    ['tool_call.decided', { ...decided, arguments: {} }, 'payload'],
    ['artifact.attached', agent, 'payload.artifact_id'],
    ['artifact.attached', { ...attached, name: 'Test report' }, 'payload'],
    ['review.requested', { ...agent, summary: 'Done.' }, 'payload'],
    ['review.requested', { ...agent, fencing_token: 0 }, 'payload.fencing_token'],
  ])('refuse an invalid %s payload at %j', (type, payload, path) => {
    expect(checkNewEvent(eventCatalogue, { type, version: 1, payload })).toMatchObject({
      ok: false,
      error: { code: 'InvalidEventPayload', path },
    });
  });

  it('have no version past 1 yet', () => {
    for (const [type, versions] of Object.entries(eventCatalogue)) {
      expect(versions.latestVersion, type).toBe(1);
    }
  });
});
