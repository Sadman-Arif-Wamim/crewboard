// What a run asks the API (P1-25, P1-26), as the lease's holder: the ticket for the agent's
// prompt, the run's capability token, the agent's progress, and the run's branch. Every call sends
// the lease's fencing token.
import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import type { OrgId } from '@crewboard/kernel';
import type { CrewboardClient } from '@crewboard/sdk';
import type { LostLease, RunApi } from './agent-job.ts';
import { UnexpectedAnswer, type ClaimedJob } from './api.ts';

export type CapabilityAnswer =
  | {
      readonly kind: 'capability';
      /** A secret: kept in memory for the run's agent, never written to disk or logged. */
      readonly token: string;
      readonly expiresAt: string;
    }
  | LostLease;

/** Gets the token a run's agent calls the board's tools with (ADR 0011). */
export interface CapabilityApi {
  capabilityOf(job: ClaimedJob, signal: AbortSignal): Promise<CapabilityAnswer>;
}

/** What a planner's agent plans from: a person's brief, untrusted text (ADR 0037). */
export interface PromptBrief {
  readonly title: string;
  readonly text: string;
}

/** Reads the brief of a planner's job. */
export interface BriefApi {
  briefOf(
    job: ClaimedJob,
    signal: AbortSignal,
  ): Promise<{ readonly kind: 'brief'; readonly brief: PromptBrief } | LostLease>;
}

function problemOf(error: unknown): { readonly code?: string; readonly detail?: string } {
  if (typeof error !== 'object' || error === null) {
    return {};
  }
  return {
    ...('code' in error && typeof error.code === 'string' ? { code: error.code } : {}),
    ...('detail' in error && typeof error.detail === 'string' ? { detail: error.detail } : {}),
  };
}

/** A refusal every fenced call shares: a lost lease, or a revoked credential. */
function lostOrRevoked(
  status: number,
): { readonly kind: 'lost' } | { readonly kind: 'revoked' } | undefined {
  if (status === 401) {
    return { kind: 'revoked' };
  }
  return status === 404 || status === 409 ? { kind: 'lost' } : undefined;
}

export function runApi(
  client: CrewboardClient,
  orgId: OrgId,
  credential: string,
  newKey: () => string = randomUUID,
): RunApi & CapabilityApi & BriefApi {
  const headers = { authorization: `Bearer ${credential}` };
  const write = (job: ClaimedJob) => ({
    path: { org_id: orgId, job_id: job.id },
    header: { 'idempotency-key': newKey() },
  });

  return {
    ticketOf: async (job, signal) => {
      const { data, error, response } = await client.GET(
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/ticket',
        {
          params: {
            path: { org_id: orgId, job_id: job.id },
            header: { 'crewboard-fencing-token': job.fencingToken },
          },
          headers,
          signal,
        },
      );
      if (data !== undefined) {
        return { kind: 'ticket', ticket: data };
      }
      const refused = lostOrRevoked(response.status);
      if (refused !== undefined) {
        return refused;
      }
      throw new UnexpectedAnswer(
        'Reading the job’s ticket',
        response.status,
        problemOf(error).code,
      );
    },

    briefOf: async (job, signal) => {
      const { data, error, response } = await client.GET(
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/brief',
        {
          params: {
            path: { org_id: orgId, job_id: job.id },
            header: { 'crewboard-fencing-token': job.fencingToken },
          },
          headers,
          signal,
        },
      );
      if (data !== undefined) {
        return { kind: 'brief', brief: data };
      }
      const refused = lostOrRevoked(response.status);
      if (refused !== undefined) {
        return refused;
      }
      throw new UnexpectedAnswer('Reading the job’s brief', response.status, problemOf(error).code);
    },

    capabilityOf: async (job, signal) => {
      const { data, error, response } = await client.GET(
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/capability-token',
        {
          params: {
            path: { org_id: orgId, job_id: job.id },
            header: { 'crewboard-fencing-token': job.fencingToken },
          },
          headers,
          signal,
        },
      );
      if (data !== undefined) {
        return { kind: 'capability', token: data.token, expiresAt: data.expires_at };
      }
      const refused = lostOrRevoked(response.status);
      if (refused !== undefined) {
        return refused;
      }
      throw new UnexpectedAnswer(
        'Getting the run’s capability token',
        response.status,
        problemOf(error).code,
      );
    },

    sendProgress: async (job, entries, signal) => {
      const { error, response } = await client.POST(
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/progress',
        {
          params: write(job),
          headers,
          body: { fencing_token: job.fencingToken, entries: [...entries] },
          signal,
        },
      );
      if (response.ok) {
        return 'stored';
      }
      const { code } = problemOf(error);
      if (response.status === 409 && code === 'ProgressLimitReached') {
        return 'limit-reached';
      }
      if (lostOrRevoked(response.status) !== undefined) {
        return 'lost';
      }
      if (response.status < 500) {
        return 'refused';
      }
      throw new UnexpectedAnswer('Sending progress', response.status, code);
    },

    pushBranch: async (job, bundlePath, signal) => {
      const bundle = await openAsBlob(bundlePath);
      const params = write(job);
      const { data, error, response } = await client.PUT(
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/branch',
        {
          params: {
            ...params,
            header: { ...params.header, 'crewboard-fencing-token': job.fencingToken },
          },
          headers: { ...headers, 'content-type': 'application/x-git-bundle' },
          // The schema types the body as text; the serializer sends the bundle file itself.
          body: bundlePath,
          bodySerializer: () => bundle,
          signal,
        },
      );
      if (data !== undefined) {
        return { kind: 'pushed', commit: data.commit };
      }
      const { code, detail } = problemOf(error);
      if (response.status === 413) {
        return { kind: 'too-large' };
      }
      if (response.status === 422 && code === 'RunBranchRefused') {
        return { kind: 'refused', message: detail ?? 'The server refused the branch.' };
      }
      const refused = lostOrRevoked(response.status);
      if (refused !== undefined) {
        return refused;
      }
      throw new UnexpectedAnswer('Pushing the run’s branch', response.status, code);
    },
  };
}
