import { describe, expect, it } from 'vitest';
import { defaultRoleLimits, roleLimitsJson } from '../agent-profile/role-limits.ts';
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

const claimed = { ...stageJob, engine: 'alt-sim' };
const profile = {
  org_id: orgId,
  updated_by: userId,
  revision: 1,
  planner: ['sim'],
  builder: ['alt-sim', 'sim'],
  qa: ['sim'],
  limits: roleLimitsJson(defaultRoleLimits),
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
const briefId = '01936d8a-0000-7000-8000-00000000000b';
const proposalId = '01936d8a-0000-7000-8000-00000000000c';
const brief = { org_id: orgId, project_id: projectId, brief_id: briefId };
/** The same IDs as a ticket's, for a planner's job on a brief. */
function forBrief<T extends { ticket_id: string }>(
  payload: T,
): Omit<T, 'ticket_id'> & { brief_id: string } {
  const rest: Partial<T> = { ...payload };
  delete rest.ticket_id;
  return { ...(rest as Omit<T, 'ticket_id'>), brief_id: briefId };
}
const plannerCall = {
  ...forBrief(decided),
  tool: 'propose_plan',
  decision: 'allowed',
  reason: null,
};
const attached = { ...agent, artifact_id: '01936d8a-0000-7000-8000-000000000009' };
const review = { ...ticket, review_id: '01936d8a-0000-7000-8000-00000000000a' };
const opened = { ...review, run_id: stageJob.run_id, commit };
const reviewDecided = { ...review, commit, decision: 'approved', decided_by: userId };

const attempt = {
  org_id: orgId,
  project_id: projectId,
  import_id: '01936d8a-0000-7000-8000-00000000000b',
};

const invite = { org_id: orgId, invite_id: '01936d8a-0000-7000-8000-00000000000d' };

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
  ...(['admin', 'member'] as const).map(
    (role) =>
      [
        'member.role_changed',
        { org_id: orgId, user_id: userId, role, changed_by: userId },
      ] as const,
  ),
  ['member.removed', { org_id: orgId, user_id: userId, removed_by: userId }],
  ['invite.created', { ...invite, created_by: userId }],
  ['invite.revoked', { ...invite, revoked_by: userId }],
  ['invite.accepted', { ...invite, accepted_by: userId }],
  ['project.created', { org_id: orgId, project_id: projectId, created_by: userId }],
  ['repository.ready', { org_id: orgId, project_id: projectId, initial_commit: commit }],
  ['repository.import_requested', { ...attempt, source: 'bundle', requested_by: userId }],
  ['repository.import_requested', { ...attempt, source: 'url', requested_by: userId }],
  ['repository.import_failed', { ...attempt, reason: 'no_default_branch' }],
  [
    'ticket.created',
    { org_id: orgId, project_id: projectId, ticket_id: ticketId, created_by: userId },
  ],
  ['ticket.edited', { ...ticket, edited_by: userId, fields: ['title', 'acceptance_criteria'] }],
  ['ticket.edited', { ...ticket, edited_by: userId, fields: ['labels'] }],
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
  ['stage_job.claimed', claimed],
  ['stage_job.claimed', { ...claimed, engine: null }],
  ['agent_profile.updated', profile],
  ['stage_job.released', { ...stageJob, reason: 'shutdown' }],
  ['stage_job.released', { ...stageJob, reason: 'runner_error' }],
  ['stage_job.completed', { ...stageJob, outcome: 'succeeded' }],
  ['stage_job.completed', { ...stageJob, outcome: 'failed' }],
  ['tool_call.decided', decided],
  ['tool_call.decided', { ...decided, decision: 'allowed', reason: null }],
  ['artifact.attached', attached],
  ['review.requested', agent],
  ['stage_job.queued', forBrief(stageAttempt)],
  ['stage_job.abandoned', forBrief(abandoned)],
  ['stage_job.claimed', forBrief(claimed)],
  ['stage_job.released', forBrief({ ...stageJob, reason: 'shutdown' })],
  ['stage_job.completed', forBrief({ ...stageJob, outcome: 'succeeded' })],
  ['tool_call.decided', plannerCall],
  ['tool_call.decided', { ...decided, tool: 'propose_plan' }],
  ['brief.submitted', { ...brief, submitted_by: userId }],
  [
    'plan.proposed',
    { ...brief, proposal_id: proposalId, run_id: stageJob.run_id, job_id: stageJob.job_id },
  ],
  [
    'plan.approved',
    { ...brief, proposal_id: proposalId, approved_by: userId, ticket_ids: [ticketId] },
  ],
  ['plan.rejected', { ...brief, proposal_id: proposalId, rejected_by: userId }],
  ['brief.planning_failed', brief],
] as const;

/** Writers always write the latest version (ADR 0010). */
function latestOf(type: string): number {
  return Object.hasOwn(eventCatalogue, type)
    ? eventCatalogue[type as keyof typeof eventCatalogue].latestVersion
    : 1;
}

describe('the catalogue event types', () => {
  it.each(valid)('accept a %s payload at its latest version', (type, payload) => {
    expect(checkNewEvent(eventCatalogue, { type, version: latestOf(type), payload }).ok).toBe(true);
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
    [
      'member.role_changed',
      { org_id: orgId, user_id: userId, role: 'owner', changed_by: userId },
      'payload.role',
    ],
    ['member.removed', { org_id: orgId, user_id: userId }, 'payload.removed_by'],
    ['invite.created', { ...invite, created_by: userId, token: 'example' }, 'payload'],
    ['invite.revoked', { ...invite, created_by: userId }, 'payload.revoked_by'],
    ['invite.accepted', { org_id: orgId, accepted_by: userId }, 'payload.invite_id'],
    ['project.created', { org_id: orgId, created_by: userId }, 'payload.project_id'],
    [
      'project.created',
      { org_id: orgId, project_id: projectId, created_by: userId, key: 'CREW' },
      'payload',
    ],
    [
      'repository.import_requested',
      {
        ...{ ...attempt, source: 'url', requested_by: userId },
        url: 'https://git.example.com/project',
      },
      'payload',
    ],
    [
      'repository.import_failed',
      { ...attempt, reason: 'Something a tool printed' },
      'payload.reason',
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
    ['ticket.edited', { ...ticket, edited_by: userId, fields: [] }, 'payload.fields'],
    ['ticket.edited', { ...ticket, edited_by: userId, fields: ['notes'] }, 'payload.fields[0]'],
    ['ticket.edited', { ...ticket, edited_by: userId, fields: ['lane', 'lane'] }, 'payload.fields'],
    [
      'ticket.edited',
      { ...ticket, edited_by: userId, fields: ['title'], title: 'Add a health endpoint' },
      'payload',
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
    ['stage_job.claimed', stageJob, 'payload.engine'],
    ['stage_job.claimed', { ...claimed, engine: '/usr/bin/agent' }, 'payload.engine'],
    ['agent_profile.updated', { ...profile, qa: [] }, 'payload.qa'],
    ['agent_profile.updated', { ...profile, revision: 0 }, 'payload.revision'],
    ['stage_job.claimed', { ...claimed, stage: 'Build' }, 'payload.stage'],
    ['stage_job.claimed', { ...claimed, stage: 'build stage' }, 'payload.stage'],
    ['stage_job.claimed', { ...claimed, attempt: 0 }, 'payload.attempt'],
    ['stage_job.claimed', { ...claimed, fencing_token: 0 }, 'payload.fencing_token'],
    ['stage_job.claimed', { ...claimed, job_id: 'not-an-id' }, 'payload.job_id'],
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
    ['stage_job.claimed', { ...claimed, brief_id: briefId }, 'payload.ticket_id'],
    ['stage_job.claimed', { ...forBrief(claimed), brief_id: 'x' }, 'payload.brief_id'],
    ['stage_job.queued', { ...forBrief(stageAttempt), brief_id: undefined }, 'payload.ticket_id'],
    ['tool_call.decided', { ...plannerCall, ticket_id: ticketId }, 'payload.ticket_id'],
    ['artifact.attached', forBrief(attached), 'payload.ticket_id'],
    [
      'plan.approved',
      { ...brief, proposal_id: proposalId, approved_by: userId, ticket_ids: [] },
      'payload.ticket_ids',
    ],
    [
      'plan.rejected',
      { ...brief, proposal_id: proposalId, rejected_by: userId, reason: 'No' },
      'payload',
    ],
    ['brief.submitted', { ...brief, submitted_by: userId, title: 'Notes' }, 'payload'],
  ])('refuse an invalid %s payload at %j', (type, payload, path) => {
    expect(checkNewEvent(eventCatalogue, { type, version: latestOf(type), payload })).toMatchObject(
      {
        ok: false,
        error: { code: 'InvalidEventPayload', path },
      },
    );
  });

  it('refuse a planner’s tool at version 1 of tool_call.decided', () => {
    const upcast = eventCatalogue['tool_call.decided'].readVersion(1, {
      ...decided,
      tool: 'propose_plan',
    });

    expect(upcast).toMatchObject({ ok: false, error: { path: 'payload.tool' } });
  });

  it('refuse the summary tool at version 2 of tool_call.decided, and read the rest as it was', () => {
    const decidedEvent = eventCatalogue['tool_call.decided'];

    expect(decidedEvent.readVersion(2, { ...decided, tool: 'get_project_summary' })).toMatchObject({
      ok: false,
      error: { path: 'payload.tool' },
    });
    expect(decidedEvent.readVersion(2, decided)).toEqual({ ok: true, value: decided });
  });

  it('read a claim from before engines were recorded as one without an engine', () => {
    const { ok, value } = eventCatalogue['stage_job.claimed'].readVersion(2, stageJob) as {
      ok: boolean;
      value: unknown;
    };

    expect([ok, value]).toEqual([true, { ...stageJob, engine: null }]);
  });

  it('have version 2 only for jobs and profiles, and 3 only for claims and tool calls', () => {
    const second = [
      'stage_job.queued',
      'stage_job.released',
      'stage_job.completed',
      'stage_job.abandoned',
      'agent_profile.updated',
    ];
    const third = ['stage_job.claimed', 'tool_call.decided'];
    for (const [type, versions] of Object.entries(eventCatalogue)) {
      const latest = third.includes(type) ? 3 : second.includes(type) ? 2 : 1;
      expect(versions.latestVersion, type).toBe(latest);
    }
  });
});
