// Builders for integration tests. They write as the schema owner, a superuser that row-level
// security does not apply to, so a test can set up several organizations at once.
import { createHash, randomBytes } from 'node:crypto';
import {
  progressEntryBytes,
  summaryFormat,
  type ImportFailureReason,
  type ProgressEntry,
  type ProjectSummary,
  type TicketStatus,
} from '@crewboard/domain';
import {
  ArtifactId,
  BriefId,
  ImportId,
  InviteId,
  LeaseId,
  OrgId,
  PlanProposalId,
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

/** Makes `userId` a member of the organization, as a sign-up or an invitation would. */
export async function aMembership(
  owner: DatabasePool,
  member: { readonly orgId: OrgId; readonly userId: UserId; readonly role: 'admin' | 'member' },
): Promise<void> {
  await owner.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    member.orgId,
    member.userId,
    member.role,
  ]);
}

/** Many new people, all members of the organization, in one statement; answers their IDs in order. */
export async function manyMembers(
  owner: DatabasePool,
  ids: IdGenerator,
  members: { readonly orgId: OrgId; readonly count: number },
): Promise<readonly UserId[]> {
  const userIds = Array.from({ length: members.count }, () => UserId.generate(ids));
  await owner.query(
    `WITH people AS (
       INSERT INTO users (id, display_name) SELECT id, 'Example User' FROM unnest($2::uuid[]) AS id
       RETURNING id
     )
     INSERT INTO memberships (org_id, user_id, role) SELECT $1, id, 'member' FROM people`,
    [members.orgId, userIds],
  );
  return userIds.toSorted();
}

/** Someone who left the organization a while ago. */
export async function aFormerMember(
  owner: DatabasePool,
  ids: IdGenerator,
  orgId: OrgId,
): Promise<UserId> {
  const userId = await aUser(owner, ids);
  await owner.query(
    `INSERT INTO former_members (org_id, user_id, display_name, left_at)
     VALUES ($1, $2, 'Example Former Member', now())`,
    [orgId, userId],
  );
  return userId;
}

/** An open invite made now, and its token, which only the link has. It ends in a week, unless told. */
export async function anInvite(
  owner: DatabasePool,
  ids: IdGenerator,
  invite: {
    readonly orgId: OrgId;
    readonly createdBy: UserId;
    readonly expiresAtEpochMs?: number;
  },
): Promise<{ readonly id: InviteId; readonly token: Buffer; readonly tokenHash: Buffer }> {
  const id = InviteId.generate(ids);
  const token = randomBytes(32);
  const tokenHash = createHash('sha256').update(token).digest();
  const expiresAt = new Date(invite.expiresAtEpochMs ?? Date.now() + 7 * 24 * 60 * 60_000);
  await owner.query(
    `INSERT INTO invites (id, org_id, token_hash, created_by, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz - interval '7 days', $5)`,
    [id, invite.orgId, tokenHash, invite.createdBy, expiresAt],
  );
  return { id, token, tokenHash };
}

/**
 * An organization with a member, an open invite and someone who left, a project with a failed import and two tickets, the first labelled and waiting for
 * the other, an idempotency record, a paired runner holding a stage job of the first ticket, with one progress
 * entry, an artifact and a request for a review, a merge of the other ticket, a request to pair
 * another runner, a brief with a planner's job and its proposal, and an agent profile.
 */
export async function aPopulatedOrganization(
  owner: DatabasePool,
  ids: IdGenerator,
  options: {
    /** The commit its merge records, when a test makes it exist in a real repository. */
    readonly mergeCommitFor?: (orgId: OrgId, projectId: ProjectId) => Promise<string>;
  } = {},
): Promise<{ readonly orgId: OrgId; readonly userId: UserId; readonly projectId: ProjectId }> {
  const orgId = await anOrganization(owner, ids);
  const userId = await aUser(owner, ids);
  const projectId = ProjectId.generate(ids);
  await aMembership(owner, { orgId, userId, role: 'admin' });
  await aFormerMember(owner, ids, orgId);
  await anInvite(owner, ids, { orgId, createdBy: userId });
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
  await aProjectSummary(owner, { orgId, projectId });
  // A project crewboard filled has no attempts; one is enough to show who may read them.
  await anImport(owner, ids, { orgId, projectId, requestedBy: userId, reason: 'damaged' });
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
    "INSERT INTO project_labels (org_id, project_id, key, name) VALUES ($1, $2, 'bug', 'Bug')",
    [orgId, projectId],
  );
  await owner.query(
    `INSERT INTO ticket_labels (org_id, project_id, ticket_id, label_key)
     VALUES ($1, $2, $3, 'bug')`,
    [orgId, projectId, ticketId],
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
     VALUES ($1, $2, $3, $4, $5, 'merged', $6, now())`,
    [
      orgId,
      projectId,
      blockerId,
      RunId.generate(ids),
      exampleBaseCommit,
      (await options.mergeCommitFor?.(orgId, projectId)) ?? exampleBaseCommit,
    ],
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
  const briefId = await aBrief(owner, ids, { orgId, projectId, submittedBy: userId });
  // Abandoned, so no claim in a test of this organization ever picks it up.
  const plannerJobId = StageJobId.generate(ids);
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, brief_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token, abandoned_at, abandon_reason
     )
     VALUES ($1, $2, $3, $4, $5, 'plan', 1, $6, now(), 'abandoned', 1, now(), 'superseded')`,
    [plannerJobId, orgId, projectId, briefId, RunId.generate(ids), exampleBaseCommit],
  );
  await aPlanProposal(owner, ids, { orgId, projectId, briefId, jobId: plannerJobId });
  await anAgentProfile(owner, { orgId, updatedBy: userId, builder: ['sim'] });
  return { orgId, userId, projectId };
}

/** A ticket in any status, with the columns that status needs beside it, written without events. */
export async function aTicketIn(
  owner: DatabasePool,
  ids: IdGenerator,
  ticket: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly status: TicketStatus;
    /** Who approved it, if it is done. */
    readonly userId: UserId;
  },
): Promise<TicketId> {
  const ticketId = TicketId.generate(ids);
  const { status } = ticket;
  await owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at,
       status, status_since, run_id, approved_by, block_reason)
     VALUES ($1, $2, $3, 'Example ticket', '', 'docs', now(), $4, $5, $6, $7, $8)`,
    [
      ...[ticketId, ticket.orgId, ticket.projectId, status],
      status === 'Draft' ? null : new Date(),
      status === 'InProgress' || status === 'InQa' ? RunId.generate(ids) : null,
      status === 'Done' ? ticket.userId : null,
      status === 'Blocked' ? 'Waiting for credentials' : null,
    ],
  );
  return ticketId;
}

/** The organization's agent profile: `builder` for that role, the simulated agent for the others. */
export async function anAgentProfile(
  owner: DatabasePool,
  profile: {
    readonly orgId: OrgId;
    readonly updatedBy: UserId;
    readonly builder: readonly string[];
  },
): Promise<void> {
  await owner.query(
    `INSERT INTO agent_profiles (org_id, revision, planner, builder, qa, updated_by, updated_at)
     VALUES ($1, 1, '{sim}', $2, '{sim}', $3, now())`,
    [profile.orgId, profile.builder, profile.updatedBy],
  );
}

/** A project whose repository a person imports, before the first attempt. */
export async function anImportedProject(
  owner: DatabasePool,
  ids: IdGenerator,
  orgId: OrgId,
  // Unique in the organization, so give each further project its own.
  key = 'IMPORT',
): Promise<ProjectId> {
  const projectId = ProjectId.generate(ids);
  await owner.query(
    `INSERT INTO projects (id, org_id, key, name, is_imported)
     VALUES ($1, $2, $3, 'Example Project', true)`,
    [projectId, orgId, key],
  );
  return projectId;
}

/** One attempt to import a bundle: failed for `reason`, or still queued without one. */
export async function anImport(
  owner: DatabasePool,
  ids: IdGenerator,
  attempt: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly requestedBy: UserId;
    readonly reason?: ImportFailureReason;
    /** Where it is cloned from; without one, it is an uploaded bundle. */
    readonly url?: string;
  },
): Promise<ImportId> {
  const id = ImportId.generate(ids);
  const reason = attempt.reason ?? null;
  await owner.query(
    `INSERT INTO project_imports (
       id, org_id, project_id, source, url, bytes, requested_by, requested_at, expires_at, status,
       phase, reason, ended_at
     )
     VALUES (
       $1, $2, $3, CASE WHEN $6::text IS NULL THEN 'bundle' ELSE 'url' END, $6, 1024, $4, now(), now() + interval '2 hours',
       CASE WHEN $5::text IS NULL THEN 'running' ELSE 'failed' END, 'queued', $5,
       CASE WHEN $5::text IS NULL THEN NULL ELSE now() END
     )`,
    [id, attempt.orgId, attempt.projectId, attempt.requestedBy, reason, attempt.url ?? null],
  );
  return id;
}

/** A project of the organization whose repository is ready, as a worker records it. */
export async function aReadyProject(
  owner: DatabasePool,
  ids: IdGenerator,
  orgId: OrgId,
  // Unique in the organization, so give each further project its own.
  key = 'PLAN',
): Promise<ProjectId> {
  const projectId = ProjectId.generate(ids);
  await owner.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
    projectId,
    orgId,
    key,
    'Example Project',
  ]);
  await owner.query(
    'INSERT INTO project_repositories (project_id, org_id, initial_commit, ready_at) VALUES ($1, $2, $3, now())',
    [projectId, orgId, exampleBaseCommit],
  );
  return projectId;
}

/** The project's summary; of the commit its repository began with, unless told otherwise. */
export async function aProjectSummary(
  owner: DatabasePool,
  made: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly commit?: string;
    readonly format?: number;
  },
): Promise<void> {
  const summary: ProjectSummary = {
    tree: { files: 1, folders: [], hidden: 0, unnamed: 0, isPartial: false },
    ...{ languages: [], test: null, install: null, readme: null },
    pipeline: { source: 'default', testCommands: [['npm', 'test']], isCut: false },
  };
  await owner.query(
    `INSERT INTO project_summaries (org_id, project_id, commit, format, summary, made_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [
      ...[made.orgId, made.projectId, made.commit ?? exampleBaseCommit],
      ...[made.format ?? summaryFormat, JSON.stringify(summary)],
    ],
  );
}

/** A decided merge of the ticket: into `mergeCommit`, or in conflict without one. */
export async function aTicketMerge(
  owner: DatabasePool,
  ids: IdGenerator,
  merge: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly mergeCommit: string | null;
    readonly decidedAtEpochMs: number;
  },
): Promise<void> {
  await owner.query(
    `INSERT INTO ticket_merges (
       org_id, project_id, ticket_id, run_id, approved_commit, outcome, merge_commit, main_commit,
       conflict_summary, decided_at
     )
     VALUES (
       $1, $2, $3, $4, $5, CASE WHEN $6::text IS NULL THEN 'conflicted' ELSE 'merged' END, $6,
       CASE WHEN $6::text IS NULL THEN $5 END, CASE WHEN $6::text IS NULL THEN 'Example.' END, $7
     )`,
    [
      ...[merge.orgId, merge.projectId, merge.ticketId, RunId.generate(ids), exampleBaseCommit],
      ...[merge.mergeCommit, new Date(merge.decidedAtEpochMs)],
    ],
  );
}

/** A draft ticket of the project, in the backend lane. */
export async function aTicket(
  owner: DatabasePool,
  ids: IdGenerator,
  ticket: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly title?: string;
    /** Now, unless the test cares about the order of tickets. */
    readonly createdAtEpochMs?: number;
  },
): Promise<TicketId> {
  const id = TicketId.generate(ids);
  await owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
     VALUES ($1, $2, $3, $4, '', 'backend', $5)`,
    [
      ...[id, ticket.orgId, ticket.projectId, ticket.title ?? 'An example ticket'],
      new Date(ticket.createdAtEpochMs ?? Date.now()),
    ],
  );
  return id;
}

/** A runner of the organization that `approvedBy` paired. Its credential hash is its ID's own. */
export async function aPairedRunner(
  owner: DatabasePool,
  ids: IdGenerator,
  runner: { readonly orgId: OrgId; readonly approvedBy: UserId },
): Promise<RunnerId> {
  const runnerId = RunnerId.generate(ids);
  await owner.query(
    `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
     VALUES ($1, $2, 'example-runner', $3, $4, now(), now())`,
    [runnerId, runner.orgId, createHash('sha256').update(runnerId).digest(), runner.approvedBy],
  );
  return runnerId;
}

/** A brief a person submitted, still planning. */
export async function aBrief(
  owner: DatabasePool,
  ids: IdGenerator,
  brief: { readonly orgId: OrgId; readonly projectId: ProjectId; readonly submittedBy: UserId },
): Promise<BriefId> {
  const id = BriefId.generate(ids);
  await owner.query(
    `INSERT INTO briefs (org_id, id, project_id, title, body, submitted_by, submitted_at, status)
     VALUES ($1, $2, $3, 'Example brief', 'Build an example.', $4, now(), 'planning')`,
    [brief.orgId, id, brief.projectId, brief.submittedBy],
  );
  return id;
}

/** A queued planner's job of the brief, starting from `exampleBaseCommit` with token 0. */
export async function aQueuedPlannerJob(
  owner: DatabasePool,
  ids: IdGenerator,
  job: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly briefId: BriefId;
    readonly queuedAtEpochMs: number;
  },
): Promise<StageJobId> {
  const id = StageJobId.generate(ids);
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, brief_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token
     )
     VALUES ($1, $2, $3, $4, $5, 'plan', 1, $6, $7, 'queued', 0)`,
    [
      id,
      job.orgId,
      job.projectId,
      job.briefId,
      RunId.generate(ids),
      exampleBaseCommit,
      new Date(job.queuedAtEpochMs),
    ],
  );
  return id;
}

/** The brief's next proposal, of one ticket unless told otherwise, which becomes its latest. */
export async function aPlanProposal(
  owner: DatabasePool,
  ids: IdGenerator,
  proposal: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly briefId: BriefId;
    readonly jobId: StageJobId;
    /** Given in the plan's order; each waits for none of the others. */
    readonly titles?: readonly string[];
  },
): Promise<PlanProposalId> {
  const id = PlanProposalId.generate(ids);
  const plan = {
    tickets: (proposal.titles ?? ['An example']).map((title, index) => ({
      key: index === 0 ? 'example' : `example-${String(index)}`,
      ...{ title, description: '', lane: 'backend', blocked_by: [] },
    })),
  };
  await owner.query(
    `INSERT INTO plan_proposals (org_id, id, brief_id, project_id, number, job_id, run_id, plan, proposed_at)
     SELECT $1, $2, $3, $4,
       (SELECT count(*) + 1 FROM plan_proposals WHERE org_id = $1 AND brief_id = $3),
       j.id, j.run_id, $6, now()
     FROM stage_jobs AS j WHERE j.org_id = $1 AND j.id = $5`,
    [
      proposal.orgId,
      id,
      proposal.briefId,
      proposal.projectId,
      proposal.jobId,
      JSON.stringify(plan),
    ],
  );
  await owner.query(
    "UPDATE briefs SET status = 'proposed', proposal_id = $3 WHERE org_id = $1 AND id = $2",
    [proposal.orgId, proposal.briefId, id],
  );
  return id;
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
    /** The run it belongs to; a new run unless given. */
    readonly runId?: RunId;
    /** The trace it was queued in; none unless given. */
    readonly traceparent?: string;
  },
): Promise<StageJobId> {
  const id = StageJobId.generate(ids);
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token, traceparent, role
     )
     VALUES ($1, $2, $3, $4, $5, $6, $10, $9, $7, 'queued', $8, $11, $12)`,
    [
      id,
      job.orgId,
      job.projectId,
      job.ticketId,
      job.runId ?? RunId.generate(ids),
      job.stage ?? 'build',
      new Date(job.queuedAtEpochMs),
      job.fencingToken ?? 0,
      job.baseCommit ?? exampleBaseCommit,
      job.attempt ?? 1,
      job.traceparent ?? null,
      job.stage === 'qa' ? 'qa' : 'builder',
    ],
  );
  return id;
}

/**
 * `count` queued build jobs of the ticket, each in a run of its own, in one statement: enough
 * rows for the planner to prefer an index, for tests that print a query's plan.
 */
export async function manyQueuedStageJobs(
  owner: DatabasePool,
  ids: IdGenerator,
  jobs: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly count: number;
  },
): Promise<void> {
  const jobIds = Array.from({ length: jobs.count }, () => StageJobId.generate(ids));
  const runIds = Array.from({ length: jobs.count }, () => RunId.generate(ids));
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token
     )
     SELECT seeded.id, $1, $2, $3, seeded.run_id, 'build', 1, $6, now(), 'queued', 0
     FROM unnest($4::uuid[], $5::uuid[]) AS seeded (id, run_id)`,
    [jobs.orgId, jobs.projectId, jobs.ticketId, jobIds, runIds, exampleBaseCommit],
  );
}

/**
 * A stage job that ended at `endedAtEpochMs`, by being abandoned or, for a runner that finished
 * it, completed, with `progressEntries` progress messages.
 */
export async function anEndedStageJob(
  owner: DatabasePool,
  ids: IdGenerator,
  job: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly endedAtEpochMs: number;
    readonly progressEntries: number;
    /** Completed by this runner; abandoned when none is given. */
    readonly completedBy?: RunnerId;
  },
): Promise<StageJobId> {
  const id = StageJobId.generate(ids);
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token
     )
     VALUES ($1, $2, $3, $4, $5, 'build', 1, $6, $7, 'queued', 1)`,
    [
      id,
      job.orgId,
      job.projectId,
      job.ticketId,
      RunId.generate(ids),
      exampleBaseCommit,
      new Date(job.endedAtEpochMs - 60_000),
    ],
  );
  if (job.progressEntries > 0) {
    await manyProgressEntries(owner, { orgId: job.orgId, jobId: id, count: job.progressEntries });
  }
  const endedAt = new Date(job.endedAtEpochMs);
  if (job.completedBy === undefined) {
    await owner.query(
      `UPDATE stage_jobs SET status = 'abandoned', abandoned_at = $3, abandon_reason = 'lease_expired'
       WHERE org_id = $1 AND id = $2`,
      [job.orgId, id, endedAt],
    );
  } else {
    await owner.query(
      `UPDATE stage_jobs SET status = 'completed', outcome = 'failed', completed_by = $3,
         completed_at = $4
       WHERE org_id = $1 AND id = $2`,
      [job.orgId, id, job.completedBy, endedAt],
    );
  }
  return id;
}

/**
 * `count` abandoned stage jobs of the ticket that ended at `endedAtEpochMs`, in one statement,
 * with no progress: enough rows for the planner to prefer an index.
 */
export async function manyEndedStageJobs(
  owner: DatabasePool,
  ids: IdGenerator,
  jobs: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly endedAtEpochMs: number;
    readonly count: number;
  },
): Promise<void> {
  const jobIds = Array.from({ length: jobs.count }, () => StageJobId.generate(ids));
  const runIds = Array.from({ length: jobs.count }, () => RunId.generate(ids));
  await owner.query(
    `INSERT INTO stage_jobs (
       id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
       fencing_token, abandoned_at, abandon_reason
     )
     SELECT seeded.id, $1, $2, $3, seeded.run_id, 'build', 1, $6, $7, 'abandoned', 1, $7,
       'lease_expired'
     FROM unnest($4::uuid[], $5::uuid[]) AS seeded (id, run_id)`,
    [
      jobs.orgId,
      jobs.projectId,
      jobs.ticketId,
      jobIds,
      runIds,
      exampleBaseCommit,
      new Date(jobs.endedAtEpochMs),
    ],
  );
}

/** `count` progress messages of the job after its last, in one statement, with token 1. */
export async function manyProgressEntries(
  owner: DatabasePool,
  progress: { readonly orgId: OrgId; readonly jobId: StageJobId; readonly count: number },
): Promise<void> {
  const entry: ProgressEntry = { kind: 'message', text: 'An example step.' };
  await owner.query(
    `INSERT INTO stage_job_progress (org_id, job_id, seq, fencing_token, kind, body, bytes, recorded_at)
     SELECT $1, $2, last.seq + n, 1, 'message', $4, $5, now()
     FROM generate_series(1, $3::integer) AS n,
       (SELECT coalesce(max(seq), 0) AS seq FROM stage_job_progress WHERE org_id = $1 AND job_id = $2) AS last`,
    [
      progress.orgId,
      progress.jobId,
      progress.count,
      JSON.stringify(entry),
      progressEntryBytes(entry),
    ],
  );
}
