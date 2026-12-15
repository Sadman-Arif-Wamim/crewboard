import { describe, expect, it } from 'vitest';
import { checkNewEvent } from './catalogue.ts';
import { eventCatalogue } from './schemas.ts';

const orgId = '01936d8a-0000-7000-8000-000000000001';
const userId = '01936d8a-0000-7000-8000-000000000002';
const projectId = '01936d8a-0000-7000-8000-000000000003';
const ticketId = '01936d8a-0000-7000-8000-000000000004';
const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';

// The payloads the identity store writes at sign-up, the project store at creation, the
// repository store when a project's repository is ready, and the ticket store at creation.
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
  ])('refuse an invalid %s payload at %j', (type, payload, path) => {
    expect(checkNewEvent(eventCatalogue, { type, version: 1, payload })).toMatchObject({
      ok: false,
      error: { code: 'InvalidEventPayload', path },
    });
  });

  it('have no version past 1 yet', () => {
    expect(Object.values(eventCatalogue).map((versions) => versions.latestVersion)).toEqual([
      1, 1, 1, 1, 1,
    ]);
  });
});
