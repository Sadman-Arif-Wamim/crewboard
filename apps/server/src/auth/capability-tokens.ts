// Signs and verifies runs' capability tokens (ADR 0011): JWTs signed with EdDSA, over Ed25519. A
// token is a secret, so nothing here logs one or puts it in an error.
import { createPublicKey, type KeyObject } from 'node:crypto';
import type { CapabilityTokens, InvalidCapability } from '@crewboard/app';
import {
  agentTools,
  parseFencingToken,
  type RunCapability,
  type StageJobSubject,
} from '@crewboard/domain';
import {
  BriefId,
  err,
  ok,
  OrgId,
  ProjectId,
  RunId,
  StageJobId,
  TicketId,
  type Clock,
  type Result,
} from '@crewboard/kernel';
import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

const algorithm = 'EdDSA';
const issuer = 'crewboard';
/** Who the token is for, so no other token the server may sign later passes as one. */
const audience = 'crewboard-agent-tools';
const tokenType = 'crewboard-run+jwt';

/** A claim read by one of the kernel's or domain's parsers. */
function parsedBy<T>(parse: (input: unknown) => Result<T, unknown>) {
  return z.unknown().transform((input, context): T => {
    const value = parse(input);
    if (!value.ok) {
      context.addIssue({ code: 'custom', message: 'Not a valid claim.' });
      return z.NEVER;
    }
    return value.value;
  });
}

const claimsSchema = z.object({
  org_id: parsedBy(OrgId.parse),
  project_id: parsedBy(ProjectId.parse),
  // A ticket's run carries ticket_id, a planner's brief_id (ADR 0037): exactly one of them.
  ticket_id: parsedBy(TicketId.parse).optional(),
  brief_id: parsedBy(BriefId.parse).optional(),
  run_id: parsedBy(RunId.parse),
  job_id: parsedBy(StageJobId.parse),
  fencing_token: parsedBy(parseFencingToken),
  tools: z.array(z.enum(agentTools)),
  exp: z.number().int(),
});

/** Whom the claims name: exactly one ticket or one brief, else nothing. */
function subjectOf(claims: {
  readonly ticket_id?: TicketId | undefined;
  readonly brief_id?: BriefId | undefined;
}): StageJobSubject | undefined {
  if (claims.ticket_id !== undefined && claims.brief_id === undefined) {
    return { kind: 'ticket', ticketId: claims.ticket_id };
  }
  if (claims.brief_id !== undefined && claims.ticket_id === undefined) {
    return { kind: 'brief', briefId: claims.brief_id };
  }
  return undefined;
}

const invalid: InvalidCapability = {
  code: 'InvalidCapability',
  message: 'The token is not a run’s capability signed by this server.',
};

/** The tokens signed and verified with `privateKey`, an Ed25519 key. */
export function createCapabilityTokens(deps: {
  readonly privateKey: KeyObject;
  readonly clock: Clock;
}): CapabilityTokens {
  const publicKey = createPublicKey(deps.privateKey);
  return {
    sign: (capability) =>
      new SignJWT({
        org_id: capability.orgId,
        project_id: capability.projectId,
        ...(capability.subject.kind === 'ticket'
          ? { ticket_id: capability.subject.ticketId }
          : { brief_id: capability.subject.briefId }),
        run_id: capability.runId,
        job_id: capability.jobId,
        fencing_token: capability.fencingToken,
        tools: [...capability.tools],
      })
        .setProtectedHeader({ alg: algorithm, typ: tokenType })
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt(Math.floor(deps.clock.nowEpochMs() / 1_000))
        .setExpirationTime(Math.floor(capability.expiresAtEpochMs / 1_000))
        .sign(deps.privateKey),

    verify: async (token) => {
      let payload: unknown;
      try {
        ({ payload } = await jwtVerify(token, publicKey, {
          algorithms: [algorithm],
          issuer,
          audience,
          typ: tokenType,
          requiredClaims: ['exp'],
          currentDate: new Date(deps.clock.nowEpochMs()),
        }));
      } catch (error) {
        if (error instanceof errors.JWTExpired) {
          // jose checks the time last, so the signature, type, issuer and audience all held.
          ({ payload } = error);
        } else if (error instanceof errors.JOSEError) {
          return err(invalid);
        } else {
          throw error;
        }
      }
      const claims = claimsSchema.safeParse(payload);
      if (!claims.success) {
        return err(invalid);
      }
      const { data } = claims;
      const subject = subjectOf(data);
      if (subject === undefined) {
        return err(invalid);
      }
      return ok({
        orgId: data.org_id,
        projectId: data.project_id,
        subject,
        runId: data.run_id,
        jobId: data.job_id,
        fencingToken: data.fencing_token,
        tools: data.tools,
        expiresAtEpochMs: data.exp * 1_000,
      } satisfies RunCapability);
    },
  };
}
