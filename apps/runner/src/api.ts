// What the runner asks the crewboard API, as answers the loop can act on. Each call is one SDK
// request; the SDK retries what is worth retrying and sends an Idempotency-Key with every write.
// An answer the runner has no plan for throws, and the caller backs off and tries again later.
import { randomUUID } from 'node:crypto';
import type {
  EngineName,
  RunLimits,
  RunnerProblem,
  StageJobReleaseReason,
  StageJobResult,
} from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import type { RolePermissions } from '@crewboard/role-contracts';
import type { CrewboardClient } from '@crewboard/sdk';
import { completionBodyOf } from './completion.ts';

/** A request to pair, as the runner keeps it while it waits for a member to approve it. */
export interface RequestedPairing {
  readonly pairingId: string;
  /** Shown in the log, for a member to type on the Agents page. */
  readonly code: string;
  /** A secret: never log it. */
  readonly pollSecret: string;
  readonly expiresAt: string;
  readonly pollIntervalMs: number;
}

export type PairingRequestAnswer =
  | { readonly kind: 'requested'; readonly pairing: RequestedPairing }
  | { readonly kind: 'unknown-organization' }
  | { readonly kind: 'refused'; readonly status: number; readonly code: string };

export type PairingPollAnswer =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'paired'; readonly runnerId: string; readonly credential: string }
  /** Expired, unknown, or claimed already: the runner must ask again. */
  | { readonly kind: 'gone'; readonly code: string };

/** A stage job the runner holds, with its lease. */
export interface ClaimedJob {
  readonly id: string;
  readonly projectId: string;
  /** The ticket of a pipeline's job; null for a planner's job, which has a brief instead. */
  readonly ticketId: string | null;
  /** The brief a planner's job plans (ADR 0037); null for a ticket's job. */
  readonly briefId: string | null;
  readonly runId: string;
  readonly stage: string;
  readonly attempt: number;
  /** The engine to run it with, by name: one the runner said it has (ADR 0043). */
  readonly engine: string;
  /** What its role is told and may do, by the contract version the server recorded (ADR 0044). */
  readonly contract: {
    readonly version: number;
    readonly instructions: string;
    readonly permissions: RolePermissions;
  };
  /** What its agent may use (ADR 0049). */
  readonly limits: RunLimits;
  /** For a job that checks work: its tests passed on `baseCommit` when it was built (ADR 0050). */
  readonly baseTestsPassed: boolean;
  /** The commit on the project's main the job starts from. */
  readonly baseCommit: string;
  /** The ticket's earlier run whose branch holds the base commit; null when main does. */
  readonly baseRunId: string | null;
  readonly fencingToken: number;
  /** How long each claim or renewal lasts; the runner renews every third of it. */
  readonly leaseDurationMs: number;
  /** The trace the job was queued in, which its run continues (ADR 0039); null if unknown. */
  readonly traceparent: string | null;
}

export type ClaimAnswer =
  | { readonly kind: 'claimed'; readonly job: ClaimedJob }
  | { readonly kind: 'none' }
  | { readonly kind: 'revoked' };

/** What a write on a held job got. `lost`: the lease is someone else's now, or ran out. */
export type FencedAnswer =
  | { readonly kind: 'done' }
  | { readonly kind: 'lost'; readonly code: string }
  | { readonly kind: 'revoked' };

/** The runner's calls, once paired. Each rejects on an answer it has no plan for. */
export interface StageJobApi {
  /**
   * Claims a job one of `engines` may run; the server keeps them as what the runner has. With a
   * `problem` it claims nothing, and only says why, for the Agents page.
   */
  claim(
    engines: readonly EngineName[],
    signal: AbortSignal,
    problem?: RunnerProblem,
  ): Promise<ClaimAnswer>;
  renew(job: ClaimedJob, signal: AbortSignal): Promise<FencedAnswer>;
  release(
    job: ClaimedJob,
    reason: StageJobReleaseReason,
    signal: AbortSignal,
  ): Promise<FencedAnswer>;
  complete(job: ClaimedJob, result: StageJobResult, signal: AbortSignal): Promise<FencedAnswer>;
}

/** What fetching a held job's repository got. */
export type RepositoryAnswer =
  | {
      readonly kind: 'bundle';
      /** The git bundle; the caller must read it to the end or cancel it. */
      readonly body: ReadableStream<Uint8Array>;
      /** From Content-Length, if the server sent one. */
      readonly sizeBytes: number | undefined;
    }
  /** The job's base commit is not on its project's main: the job can never start. */
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'lost'; readonly code: string }
  | { readonly kind: 'revoked' };

/**
 * Fetches a held job's repository (ADR 0028). Its own client, whose timeout bounds a whole
 * download; the SDK retries a 503, waiting as its Retry-After says.
 */
export interface RepositoryApi {
  fetchRepository(job: ClaimedJob, signal: AbortSignal): Promise<RepositoryAnswer>;
}

export interface PairingApi {
  requestPairing(
    name: string,
    engines: readonly EngineName[],
    signal: AbortSignal,
  ): Promise<PairingRequestAnswer>;
  pollPairing(pairing: RequestedPairing, signal: AbortSignal): Promise<PairingPollAnswer>;
}

/** Thrown for an answer the runner has no plan for. Carries the status and code, never a body. */
export class UnexpectedAnswer extends Error {
  readonly status: number;

  constructor(operation: string, status: number, code: string | undefined) {
    super(`${operation} got ${String(status)}${code === undefined ? '' : ` ${code}`}.`);
    this.name = 'UnexpectedAnswer';
    this.status = status;
  }
}

function problemCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

export function pairingApi(client: CrewboardClient, orgId: OrgId): PairingApi {
  return {
    requestPairing: async (name, engines, signal) => {
      const { data, error, response } = await client.POST('/v1/orgs/{org_id}/runner-pairings', {
        params: { path: { org_id: orgId } },
        body: { name, engines: [...engines] },
        signal,
      });
      if (data !== undefined) {
        return {
          kind: 'requested',
          pairing: {
            pairingId: data.pairing_id,
            code: data.code,
            pollSecret: data.poll_secret,
            expiresAt: data.expires_at,
            pollIntervalMs: data.poll_interval_seconds * 1_000,
          },
        };
      }
      const code = problemCode(error);
      if (response.status === 404) {
        return { kind: 'unknown-organization' };
      }
      if (response.status === 422) {
        return { kind: 'refused', status: response.status, code: code ?? 'InvalidRunnerName' };
      }
      throw new UnexpectedAnswer('Asking to pair', response.status, code);
    },

    pollPairing: async (pairing, signal) => {
      const { data, error, response } = await client.POST(
        '/v1/orgs/{org_id}/runner-pairings/{pairing_id}/claim',
        {
          params: { path: { org_id: orgId, pairing_id: pairing.pairingId } },
          headers: bearer(pairing.pollSecret),
          signal,
        },
      );
      if (response.status === 202) {
        return { kind: 'waiting' };
      }
      if (data !== undefined && 'credential' in data) {
        return { kind: 'paired', runnerId: data.runner_id, credential: data.credential };
      }
      const code = problemCode(error);
      if (response.status === 404 || response.status === 409 || response.status === 410) {
        return { kind: 'gone', code: code ?? String(response.status) };
      }
      throw new UnexpectedAnswer('Collecting the credential', response.status, code);
    },
  };
}

/** What the runner says of its own settings with each claim. */
export interface ClaimSettings {
  /** The most time they allow a run beside its agent's turn (ADR 0050). */
  readonly mostBesideTurnMs: number;
  /** Whether a project's setup can reach any registry here (ADR 0054). */
  readonly downloadsDependencies: boolean;
}

/**
 * The stage-job calls, as the runner whose credential this is. Each call is a new write, with a
 * key of its own; the SDK resends that key on its retries, so a retried claim claims once.
 */
export function stageJobApi(
  client: CrewboardClient,
  orgId: OrgId,
  credential: string,
  settings: ClaimSettings,
  newKey: () => string = randomUUID,
): StageJobApi {
  const headers = bearer(credential);
  const fenced = async (
    operation: string,
    call: Promise<{ readonly error?: unknown; readonly response: Response }>,
  ): Promise<FencedAnswer> => {
    const { error, response } = await call;
    if (response.ok) {
      return { kind: 'done' };
    }
    const code = problemCode(error);
    if (response.status === 401) {
      return { kind: 'revoked' };
    }
    if (response.status === 404 || response.status === 409) {
      return { kind: 'lost', code: code ?? String(response.status) };
    }
    throw new UnexpectedAnswer(operation, response.status, code);
  };
  const jobPath = (job: ClaimedJob) => ({
    path: { org_id: orgId, job_id: job.id },
    header: { 'idempotency-key': newKey() },
  });

  return {
    claim: async (engines, signal, problem) => {
      const { data, error, response } = await client.POST('/v1/orgs/{org_id}/stage-jobs/claim', {
        params: { path: { org_id: orgId }, header: { 'idempotency-key': newKey() } },
        body: {
          engines: [...engines],
          beside_turn_ms: settings.mostBesideTurnMs,
          downloads_dependencies: settings.downloadsDependencies,
          ...(problem === undefined ? {} : { problem }),
        },
        headers,
        signal,
      });
      if (response.status === 204) {
        return { kind: 'none' };
      }
      if (data !== undefined) {
        return {
          kind: 'claimed',
          job: {
            id: data.job.id,
            projectId: data.job.project_id,
            ticketId: data.job.ticket_id,
            briefId: data.job.brief_id,
            runId: data.job.run_id,
            stage: data.job.stage,
            attempt: data.job.attempt,
            engine: data.job.engine,
            contract: {
              version: data.job.contract.version,
              instructions: data.job.contract.instructions,
              permissions: {
                changeFiles: data.job.contract.permissions.change_files,
                runCommands: data.job.contract.permissions.run_commands,
                useNetwork: data.job.contract.permissions.use_network,
              },
            },
            limits: {
              timeMinutes: data.job.limits.time_minutes,
              steps: data.job.limits.steps,
              outputMib: data.job.limits.output_mib,
            },
            baseTestsPassed: data.job.base_tests_passed,
            baseCommit: data.job.base_commit,
            baseRunId: data.job.base_run_id,
            fencingToken: data.lease.fencing_token,
            leaseDurationMs: data.lease.lease_duration_ms,
            traceparent: data.job.traceparent,
          },
        };
      }
      if (response.status === 401) {
        return { kind: 'revoked' };
      }
      throw new UnexpectedAnswer('Claiming a job', response.status, problemCode(error));
    },
    renew: (job, signal) =>
      fenced(
        'Renewing a lease',
        client.POST('/v1/orgs/{org_id}/stage-jobs/{job_id}/renew', {
          params: jobPath(job),
          headers,
          body: { fencing_token: job.fencingToken },
          signal,
        }),
      ),
    release: (job, reason, signal) =>
      fenced(
        'Releasing a job',
        client.POST('/v1/orgs/{org_id}/stage-jobs/{job_id}/release', {
          params: jobPath(job),
          headers,
          body: { fencing_token: job.fencingToken, reason },
          signal,
        }),
      ),
    complete: (job, result, signal) =>
      fenced(
        'Completing a job',
        client.POST('/v1/orgs/{org_id}/stage-jobs/{job_id}/complete', {
          params: jobPath(job),
          headers,
          body: { fencing_token: job.fencingToken, ...completionBodyOf(result) },
          signal,
        }),
      ),
  };
}

/** The repository fetch, as the runner whose credential this is. */
export function repositoryApi(
  client: CrewboardClient,
  orgId: OrgId,
  credential: string,
): RepositoryApi {
  const headers = bearer(credential);
  return {
    fetchRepository: async (job, signal) => {
      const { data, error, response } = await client.GET(
        '/v1/orgs/{org_id}/stage-jobs/{job_id}/repository',
        {
          params: {
            path: { org_id: orgId, job_id: job.id },
            header: { 'crewboard-fencing-token': job.fencingToken },
          },
          headers,
          parseAs: 'stream',
          signal,
        },
      );
      if (response.ok && data !== undefined && data !== null) {
        const length = response.headers.get('content-length');
        return {
          kind: 'bundle',
          body: data,
          sizeBytes: length === null ? undefined : Number(length),
        };
      }
      const code = problemCode(error);
      if (response.status === 401) {
        return { kind: 'revoked' };
      }
      if (response.status === 409 && code === 'BaseCommitUnavailable') {
        return { kind: 'unavailable' };
      }
      if (response.status === 404 || response.status === 409) {
        return { kind: 'lost', code: code ?? String(response.status) };
      }
      throw new UnexpectedAnswer('Fetching the job’s repository', response.status, code);
    },
  };
}
