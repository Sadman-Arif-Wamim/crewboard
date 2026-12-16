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

// The payloads the identity store writes at sign-up, the project store at creation, the
// repository store when a project's repository is ready, and the ticket store at creation and
// when a ticket's blockers change, and the runner store when a runner is paired or revoked.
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
  ])('refuse an invalid %s payload at %j', (type, payload, path) => {
    expect(checkNewEvent(eventCatalogue, { type, version: 1, payload })).toMatchObject({
      ok: false,
      error: { code: 'InvalidEventPayload', path },
    });
  });

  it('have no version past 1 yet', () => {
    expect(Object.values(eventCatalogue).map((versions) => versions.latestVersion)).toEqual([
      1, 1, 1, 1, 1, 1, 1, 1, 1,
    ]);
  });
});
