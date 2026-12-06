// Builders for integration tests. They write as the schema owner, a superuser that row-level
// security does not apply to, so a test can set up several organizations at once.
import { OrgId, ProjectId, UserId, type IdGenerator } from '@crewboard/kernel';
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
 * An organization with a member, a project, and a row in each idempotency table:
 * idempotency_keys has no writer any more but keeps row-level security until a contract
 * migration drops it, so tenancy tests still cover it.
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
  await owner.query('INSERT INTO projects (id, org_id, name) VALUES ($1, $2, $3)', [
    projectId,
    orgId,
    'Example Project',
  ]);
  await owner.query(
    `INSERT INTO idempotency_keys (org_id, key, request_fingerprint, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 day')`,
    [orgId, 'example-idempotency-key', Buffer.alloc(32, 1)],
  );
  await owner.query(
    `INSERT INTO idempotency_records (
       org_id, principal_kind, principal_id, key, request_fingerprint,
       response_status, created_at, expires_at
     )
     VALUES ($1, 'user', $2, $3, $4, 204, now(), now() + interval '1 day')`,
    [orgId, userId, 'example-idempotency-key', Buffer.alloc(32, 1)],
  );
  return { orgId, userId, projectId };
}
