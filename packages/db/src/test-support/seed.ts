// Builders for integration tests. They write as the schema owner, a superuser that row-level
// security does not apply to, so a test can set up several organizations at once.
import { createHash } from 'node:crypto';
import {
  OrgId,
  ProjectId,
  RunnerId,
  RunnerPairingId,
  TicketId,
  UserId,
  type IdGenerator,
} from '@crewboard/kernel';
import type { DatabasePool } from '../pool.ts';

export async function anOrganization(owner: DatabasePool, ids: IdGenerator): Promise<OrgId> {
  const id = OrgId.generate(ids);
  await owner.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, 'Example Org']);
  return id;
}

export async function aUser(owner: DatabasePool, ids: IdGenerator): Promise<UserId> {
  const id = UserId.generate(ids);
  await owner.query('INSERT INTO users (id, display_name) VALUES ($1, $2)', [id, 'Example User']);
  return id;
}

/**
 * An organization with a member, a project with two tickets, one waiting for the other, an
 * idempotency record, a paired runner and a request to pair another.
 */
export async function aPopulatedOrganization(
  owner: DatabasePool,
  ids: IdGenerator,
): Promise<{ readonly orgId: OrgId; readonly userId: UserId; readonly projectId: ProjectId }> {
  const orgId = await anOrganization(owner, ids);
  const userId = await aUser(owner, ids);
  const projectId = ProjectId.generate(ids);
  await owner.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    userId,
    'owner',
  ]);
  await owner.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
    projectId,
    orgId,
    'EXAMPLE',
    'Example Project',
  ]);
  await owner.query(
    'INSERT INTO project_repositories (project_id, org_id, initial_commit, ready_at) VALUES ($1, $2, $3, now())',
    [projectId, orgId, '3b18e512dba79e4c8300dd08aeb37f8e728b8dad'],
  );
  const [ticketId, blockerId] = [TicketId.generate(ids), TicketId.generate(ids)];
  await owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
     VALUES ($1, $3, $4, 'Add a health endpoint', '', 'backend', now()),
            ($2, $3, $4, 'Set up the database', '', 'infra', now())`,
    [ticketId, blockerId, orgId, projectId],
  );
  await owner.query(
    `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
     VALUES ($1, $2, $3, $4, now())`,
    [orgId, projectId, ticketId, blockerId],
  );
  await owner.query(
    `INSERT INTO idempotency_records (
       org_id, principal_kind, principal_id, key, request_fingerprint,
       response_status, created_at, expires_at
     )
     VALUES ($1, 'user', $2, $3, $4, 204, now(), now() + interval '1 day')`,
    [orgId, userId, 'example-idempotency-key', Buffer.alloc(32, 1)],
  );
  // Hashes stand in for secrets nobody needs here. A credential hash must be unique, so it is
  // the runner ID's own.
  const runnerId = RunnerId.generate(ids);
  await owner.query(
    `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
     VALUES ($1, $2, 'example-runner', $3, $4, now(), now())`,
    [runnerId, orgId, createHash('sha256').update(runnerId).digest(), userId],
  );
  await owner.query(
    `INSERT INTO runner_pairings (id, org_id, name, code_hash, poll_secret_hash, requested_at, expires_at)
     VALUES ($1, $2, 'example-request', $3, $4, now(), now() + interval '10 minutes')`,
    [RunnerPairingId.generate(ids), orgId, Buffer.alloc(32, 2), Buffer.alloc(32, 3)],
  );
  return { orgId, userId, projectId };
}
