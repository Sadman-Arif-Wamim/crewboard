import type { PairingCodes, RunnerRegistry, RunnerStore, Tracer } from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  maxRunnerEngines,
  maxRunnerNameLength,
  runnerProblems,
  type OrganizationNotFound,
  type PairingNotFound,
} from '@crewboard/domain';
import {
  err,
  ok,
  OrgId,
  RunnerPairingId,
  type Clock,
  type IdGenerator,
  type Random,
} from '@crewboard/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { WriteDeps } from '../http/idempotency.ts';
import { domainProblem, sendProblem } from '../http/problems.ts';
import type { ClientIpOf } from '../http/client-ip.ts';
import type { RateLimiter } from '../http/rate-limit.ts';

// What the runner routes (runners.ts) share: their dependencies, the schemas of their bodies, and
// the answers they give for a path that names nothing.

/** What the runner routes need from the composition root. */
export interface RunnerDeps {
  readonly registry: RunnerRegistry;
  /** Runners and requests inside a write route's transaction, which also records its key. */
  readonly runnerStoreIn: (transaction: OrgTransaction) => RunnerStore;
  readonly codes: PairingCodes;
  /** Counts each client's requests to pair, by IP address (ADR 0026). */
  readonly pairingLimiter: RateLimiter;
}

export interface RunnerRouteDeps extends RunnerDeps {
  /** The address pairing requests are counted against. */
  readonly clientIpOf: ClientIpOf;
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
  readonly tracer: Tracer;
  readonly traceId: () => string;
}

export const tags = ['runners'];
export const isoTime = (epochMs: number) => new Date(epochMs).toISOString();
export const orgParams = z.object({ org_id: z.string() });
export const pairingParams = z.object({ org_id: z.string(), pairing_id: z.string() });

export const runnerName = z
  .string()
  .describe(
    `What the runner calls itself: 1 to ${String(maxRunnerNameLength)} characters, without control characters. Untrusted: shown only as text.`,
  );

/** What a runner sends about its engines (ADR 0043). */
export const reportedEngines = z
  .array(z.string())
  .max(maxRunnerEngines)
  .describe(
    'The names of the engines the runner can start now: lowercase letters, digits and hyphens. Left out, the simulated agent alone, sim. Never send what an engine starts.',
  );

/** What a runner sends about whether it can work (ADR 0054). */
export const reportedProblem = z
  .enum(runnerProblems)
  .describe('sandbox_outdated: the sandbox’s image is older than the runner, and must be rebuilt.');

export const pendingPairingSchema = z.object({
  id: z.string(),
  name: runnerName,
  requested_at: z.string().describe('UTC, ISO 8601.'),
  expires_at: z.string().describe('UTC, ISO 8601. It can no longer be approved after this.'),
});

export const runnerSchema = z.object({
  id: z.string(),
  name: runnerName,
  status: z
    .enum(['working', 'idle', 'offline'])
    .describe(
      'working while the runner holds a lease on a stage job; otherwise offline when it has not been in touch for 2 minutes, and idle when it has.',
    ),
  current_job: z
    .object({
      id: z.string(),
      project_id: z.string(),
      ticket_id: z.string(),
      ticket_key: z.string().describe('What people call the ticket, such as DEMO-12.'),
      ticket_title: z.string().describe('Untrusted: shown only as text.'),
      stage: z.string(),
      lease_expires_at: z.string().describe('UTC, ISO 8601.'),
    })
    .nullable()
    .describe('The stage job the runner holds a lease on; null unless it is working.'),
  engines: z
    .array(z.string())
    .describe('The engines it said it can start when it last asked for a job, by name.'),
  downloads_dependencies: z
    .boolean()
    .nullable()
    .describe(
      'Whether a project’s setup can download dependencies there, as it last said: its operator listed a registry, or it has no sandbox. Null if it never said.',
    ),
  problem: reportedProblem
    .nullable()
    .describe('What keeps it from working, as it last said; null while it can.'),
  last_seen_at: z.string().describe('UTC, ISO 8601. Recorded at most every 30 seconds.'),
  paired_at: z.string().describe('UTC, ISO 8601.'),
  approved_by: z
    .string()
    .describe('The admin who approved it, by user ID. It stays paired when they leave.'),
});

/** Secrets in a response must never be cached on the way. */
export function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}

export const organizationNotFound: OrganizationNotFound = {
  code: 'OrganizationNotFound',
  message: 'There is no organization with this ID. Check the ID the runner was started with.',
};

export const pairingNotFound: PairingNotFound = {
  code: 'PairingNotFound',
  message: 'There is no such request to pair a runner.',
};

/** Reads both IDs of a pairing route's path; an unparseable one is not found, like an unknown one. */
export function pairingPath(path: z.output<typeof pairingParams>) {
  const orgId = OrgId.parse(path.org_id);
  const pairingId = RunnerPairingId.parse(path.pairing_id);
  return orgId.ok && pairingId.ok
    ? ok({ orgId: orgId.value, pairingId: pairingId.value })
    : err(pairingNotFound);
}

export function sendDomainProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  error: Parameters<typeof domainProblem>[1],
): FastifyReply {
  return sendProblem(reply, domainProblem(request, error));
}
