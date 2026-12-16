import { authenticateRunnerRequest, type RunnerReadDeps } from '@crewboard/app';
import type { Runner, RunnerUnauthenticated } from '@crewboard/domain';
import { err, OrgId, type Result } from '@crewboard/kernel';
import type { FastifyRequest } from 'fastify';
import { requestSignalOf } from '../http/request-signal.ts';

// Runner authentication (ADR 0026). It reads only the Authorization header, never the session
// cookie; session authentication (session-context.ts) never reads Authorization.

/** Lets secret scanners recognize a leaked runner credential. */
export const runnerCredentialPrefix = 'crewboard_runner_';

/** 32 random bytes in unpadded base64url. */
const secretPattern = /^[A-Za-z0-9_-]{43}$/;

export function encodeSecret(secret: Uint8Array): string {
  return Buffer.from(secret).toString('base64url');
}

export function formatRunnerCredential(credential: Uint8Array): string {
  return `${runnerCredentialPrefix}${encodeSecret(credential)}`;
}

/** The secret after `Bearer `, decoded, if the request sends one in the expected form. */
function bearerSecret(request: FastifyRequest, prefix: string): Uint8Array | undefined {
  const header = request.headers.authorization;
  if (header?.startsWith(`Bearer ${prefix}`) !== true) {
    return undefined;
  }
  const encoded = header.slice(`Bearer ${prefix}`.length);
  return secretPattern.test(encoded)
    ? new Uint8Array(Buffer.from(encoded, 'base64url'))
    : undefined;
}

/** The poll secret a runner sends while it waits for approval. */
export function pollSecretOf(request: FastifyRequest): Uint8Array | undefined {
  return bearerSecret(request, '');
}

/** The runner credential a request sends, if any. */
export function runnerCredentialOf(request: FastifyRequest): Uint8Array | undefined {
  return bearerSecret(request, runnerCredentialPrefix);
}

const unauthenticated: RunnerUnauthenticated = {
  code: 'RunnerUnauthenticated',
  message: 'The request carries no valid runner credential for this organization.',
};

/**
 * The runner a request comes from, for runner endpoints under `/v1/orgs/{org_id}/`. A missing,
 * malformed, unknown, revoked or other-organization credential all get the same answer.
 */
export function runnerOf(
  deps: RunnerReadDeps,
  request: FastifyRequest,
  orgIdParam: string,
): Promise<Result<Runner, RunnerUnauthenticated>> {
  const orgId = OrgId.parse(orgIdParam);
  const credential = runnerCredentialOf(request);
  if (!orgId.ok || credential === undefined) {
    return Promise.resolve(err(unauthenticated));
  }
  return authenticateRunnerRequest(
    deps,
    { orgId: orgId.value, credential },
    requestSignalOf(request),
  );
}
