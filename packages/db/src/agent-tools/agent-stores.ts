import type { AgentArtifactStore, AgentReviewStore } from '@crewboard/app';
import type { EventStore } from '../events/event-store.ts';
import { integerField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { appendAgentEvent } from './agent-events.ts';

/**
 * The Postgres `AgentArtifactStore`, inside the transaction of a fenced write. The use case holds
 * the job's lock, so the count it read still holds when it adds another.
 */
export function agentArtifactStoreIn(
  transaction: OrgTransaction,
  eventStore: EventStore,
): AgentArtifactStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    countOf: async (job) => {
      const counted = await runner.query(
        `SELECT count(*)::integer AS artifacts FROM stage_job_artifacts
         WHERE org_id = $1 AND job_id = $2`,
        [orgId, job.id],
      );
      return integerField(counted.rows[0], 'artifacts');
    },
    add: async (job, artifact, event, traceId) => {
      await runner.query(
        `INSERT INTO stage_job_artifacts (org_id, id, job_id, fencing_token, name, body, attached_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          orgId,
          artifact.id,
          job.id,
          job.lease.fencingToken,
          artifact.name,
          artifact.text,
          new Date(artifact.attachedAtEpochMs),
        ],
      );
      await appendAgentEvent(transaction, eventStore, {
        type: 'artifact.attached',
        payload: event.payload,
        extra: { artifact_id: event.payload.artifactId },
        traceId,
      });
    },
  };
}

/** The Postgres `AgentReviewStore`, inside the transaction of a fenced write. */
export function agentReviewStoreIn(
  transaction: OrgTransaction,
  eventStore: EventStore,
): AgentReviewStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    isRequested: async (job) => {
      const found = await runner.query(
        `SELECT 1 FROM stage_job_review_requests
         WHERE org_id = $1 AND job_id = $2 AND fencing_token = $3`,
        [orgId, job.id, job.lease.fencingToken],
      );
      return found.rows.length > 0;
    },
    add: async (job, request, event, traceId) => {
      await runner.query(
        `INSERT INTO stage_job_review_requests (org_id, job_id, fencing_token, summary, requested_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          orgId,
          job.id,
          job.lease.fencingToken,
          request.summary,
          new Date(request.requestedAtEpochMs),
        ],
      );
      await appendAgentEvent(transaction, eventStore, {
        type: 'review.requested',
        payload: event.payload,
        extra: {},
        traceId,
      });
    },
  };
}
