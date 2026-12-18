// Builders for integration tests. They write as the schema owner, a superuser that row-level
// security does not apply to, so a test can set up several organizations at once.
import { createHash } from 'node:crypto';
import { progressEntryBytes, type ProgressEntry } from '@crewboard/domain';
import {
  ArtifactId,
  LeaseId,
  OrgId,
  ProjectId,
  ReviewId,
  RunId,
  RunnerId,
  RunnerPairingId,
  StageJobId,
  TicketId,
  UserId,
  type IdGenerator,
} from '@crewboard/kernel';
import type { DatabasePool } from '../pool.ts';

/** A commit ID for seeded jobs to start from; no repository holds it. */
export const exampleBaseCommit = 'c0ffee'.padEnd(40, '0');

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
 * idempotency record, a paired runner holding a stage job of the first ticket, with one progress
 * entry, an artifact and a request for a review, a merge of the other ticket, and a request to pair
 * another runner.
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
  const stageJobId = StageJobId.generate(ids);
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token, lease_id, holder_runner_id, lease_expires_at
     )
     VALUES (
       $1, $2, $3, $4, $5, 'build', 1, $8, now(), 'leased', 1, $6, $7, now() + interval '30 seconds'
     )`,
    [
      stageJobId,
      orgId,
      projectId,
      ticketId,
      RunId.generate(ids),
      LeaseId.generate(ids),
      runnerId,
      exampleBaseCommit,
    ],
  );
  const progress: ProgressEntry = { kind: 'message', text: 'Reading the ticket.' };
  await owner.query(
    `INSERT INTO stage_job_progress (org_id, job_id, seq, fencing_token, kind, body, bytes, recorded_at)
     VALUES ($1, $2, 1, 1, $3, $4, $5, now())`,
    [orgId, stageJobId, progress.kind, JSON.stringify(progress), progressEntryBytes(progress)],
  );
  await owner.query(
    `INSERT INTO stage_job_artifacts (org_id, id, job_id, fencing_token, name, body, attached_at)
     VALUES ($1, $2, $3, 1, 'Example notes', 'Nothing to see here.', now())`,
    [orgId, ArtifactId.generate(ids), stageJobId],
  );
  await owner.query(
    `INSERT INTO stage_job_review_requests (org_id, job_id, fencing_token, summary, requested_at)
     VALUES ($1, $2, 1, 'Example summary.', now())`,
    [orgId, stageJobId],
  );
  await owner.query(
    `INSERT INTO ticket_merges (
       org_id, project_id, ticket_id, run_id, approved_commit, outcome, merge_commit, decided_at
     )
     VALUES ($1, $2, $3, $4, $5, 'merged', $5, now())`,
    [orgId, projectId, blockerId, RunId.generate(ids), exampleBaseCommit],
  );
  await owner.query(
    `INSERT INTO ticket_reviews (
       org_id, id, project_id, ticket_id, stage, work_commit, base_commit, opened_at, status,
       decision, comment, decided_by, decided_at
     )
     VALUES (
       $1, $2, $3, $4, 'review', $5, $5, now(), 'decided', 'changes_requested', 'Example comment.',
       $6, now()
     )`,
    [orgId, ReviewId.generate(ids), projectId, ticketId, exampleBaseCommit, userId],
  );
  return { orgId, userId, projectId };
}

/**
 * A queued stage job of the ticket, as the pipeline workflow will create them, starting from
 * `fencingToken` (0 unless given) and `baseCommit` (`exampleBaseCommit` unless given), queued at
 * `queuedAtEpochMs`, as attempt `attempt` (1 unless given).
 */
export async function aQueuedStageJob(
  owner: DatabasePool,
  ids: IdGenerator,
  job: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly queuedAtEpochMs: number;
    readonly stage?: string;
    readonly attempt?: number;
    readonly fencingToken?: number;
    readonly baseCommit?: string;
  },
): Promise<StageJobId> {
  const id = StageJobId.generate(ids);
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token
     )
     VALUES ($1, $2, $3, $4, $5, $6, $10, $9, $7, 'queued', $8)`,
    [
      id,
      job.orgId,
      job.projectId,
      job.ticketId,
      RunId.generate(ids),
      job.stage ?? 'build',
      new Date(job.queuedAtEpochMs),
      job.fencingToken ?? 0,
      job.baseCommit ?? exampleBaseCommit,
      job.attempt ?? 1,
    ],
  );
  return id;
}
