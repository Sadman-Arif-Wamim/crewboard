import { STATUS_CODES } from 'node:http';
import type {
  NotAMember,
  PasskeyAlreadyRegistered,
  PasskeyRejected,
  ProjectKeyTaken,
  ProjectNotFound,
  ReviewNotFound,
  RunNotFound,
  SignInFailed,
  TicketNotFound,
  TicketNotInReview,
} from '@crewboard/app';
import type * as domain from '@crewboard/domain';
import type * as kernel from '@crewboard/kernel';
import type { ModuleFailures, Result } from '@crewboard/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OpenAPIV3_1 } from 'openapi-types';
import { z } from 'zod';

// Every problem response (RFC 9457) is built here, so the mapping from errors to HTTP lives in
// one place.

export const problemContentType = 'application/problem+json';

/**
 * A problem response body: the one schema every error response uses. Domain error fields
 * beyond `code` and `message` are added as extension members.
 */
export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    /** The request path. Absent only when the request could not be parsed at all. */
    instance: z.string().optional(),
    request_id: z.string(),
    code: z.string().optional(),
  })
  .catchall(z.unknown());

export type Problem = z.infer<typeof problemSchema>;

/** Schemas published as named OpenAPI components, so routes refer to one `Problem`. */
export const openApiComponents = z.registry<{ id: string }>();
openApiComponents.add(problemSchema, { id: 'Problem' });

const problemJson = Object.fromEntries(
  Object.entries(z.toJSONSchema(problemSchema, { target: 'draft-2020-12', io: 'output' })).filter(
    ([keyword]) => keyword !== '$schema',
  ),
);
/**
 * The `Problem` component itself. Safe to cast: OpenAPI 3.1's schema object is JSON Schema
 * 2020-12, the dialect generated here; the `$schema` keyword is dropped as the document sets it.
 */
export const problemJsonSchema = problemJson as OpenAPIV3_1.SchemaObject;

const problemContent = { content: { [problemContentType]: { schema: problemSchema } } };

/**
 * The error responses every route can send: client errors such as a request that fails its
 * schema, and server errors, including the 503 while the server shuts down.
 */
export const errorResponses = {
  '4xx': { description: 'A problem with the request', ...problemContent },
  '5xx': { description: 'A problem on the server', ...problemContent },
};

/** A specific error response for a route's schema, such as the 503 from `/readyz`. */
export function problemResponse(description: string) {
  return { description, ...problemContent };
}

/**
 * Every expected failure the domain and kernel can return, derived from their exports, and the
 * failures the use cases add.
 */
export type KnownDomainError =
  | ModuleFailures<typeof domain>
  | ModuleFailures<typeof kernel>
  | NotAMember
  | PasskeyAlreadyRegistered
  | PasskeyRejected
  | ProjectKeyTaken
  | ProjectNotFound
  | SignInFailed
  | TicketNotFound
  | ReviewNotFound
  | TicketNotInReview
  | RunNotFound
  | domain.RunBranchMissing
  | domain.WrongJobKind
  | domain.PlanNotProposed
  | domain.BriefNotFound
  | domain.PlanProposalNotFound
  | domain.RepositoryNotReady
  | domain.InviteTokenTaken;

/** `never` if any code has widened to `string`, which would leave the table below unchecked. */
type LiteralCodes<Code extends string> = string extends Code ? never : Code;

/**
 * The status for each error code. The compiler rejects a code without a status, and a status
 * for a code that no longer exists.
 */
const statusByCode = {
  InvalidTransition: 409,
  BlockersNotDone: 409,
  CycleDetected: 409,
  SelfDependency: 422,
  InvalidTicketDescription: 422,
  InvalidAcceptanceCriteria: 422,
  // A draft's edit names the revision it was made from (ADR 0058). Any other ticket's text stays.
  TicketChanged: 412,
  TicketNotDraft: 409,
  InvalidLabel: 422,
  LabelLimitReached: 409,
  UnknownLane: 422,
  BlockReasonRequired: 422,
  InvalidId: 400,
  InvalidName: 422,
  ChallengeInvalid: 400,
  PasskeyNotFound: 404,
  LastPasskey: 409,
  // Changing an organization's members (ADR 0059), decided again under the organization's lock.
  NotAMember: 403,
  AdminRequired: 403,
  MemberNotFound: 404,
  LastAdmin: 409,
  // Invites (ADR 0060). Every link that lets nobody join gets the same answer.
  InviteNotUsable: 404,
  InviteNotFound: 404,
  TooManyInvites: 409,
  InviteTokenTaken: 409,
  PasskeyAlreadyRegistered: 409,
  PasskeyRejected: 400,
  SignInFailed: 401,
  InvalidProjectKey: 422,
  ProjectKeyTaken: 409,
  ProjectNotFound: 404,
  TicketNotFound: 404,
  UnknownSeed: 422,
  // ADR 0008: a runner whose lease is not the current one gets 409 and changes nothing.
  StaleLease: 409,
  LeaseExpired: 409,
  LeaseHeld: 409,
  LeaseNotHeld: 409,
  LeaseNotDue: 409,
  StageJobNotFound: 404,
  // Claims answer 204 when no job can be claimed; refusing one job is for the claim query.
  StageJobNotClaimable: 409,
  InvalidFencingToken: 400,
  // Runner pairing (ADR 0026). A wrong poll secret is told apart from nothing: both are 404.
  InvalidRunnerName: 422,
  OrganizationNotFound: 404,
  TooManyPairingRequests: 429,
  PairingNotFound: 404,
  PairingExpired: 410,
  PairingAlreadyApproved: 409,
  PairingAlreadyClaimed: 409,
  PairingLocked: 409,
  PairingCodeMismatch: 422,
  RunnerNotFound: 404,
  RunnerUnauthenticated: 401,
  // Lease durations come from configuration, never from a request, so one reaching HTTP is a bug.
  InvalidLeaseDuration: 500,
  // Only the worker parses commit IDs, from git's own output, so one reaching HTTP is a bug.
  InvalidCommitId: 500,
  // crewboard builds every event itself, so an event the catalogue refuses is a server bug.
  UnknownEventType: 500,
  EventVersionNotLatest: 500,
  UnknownEventVersion: 500,
  InvalidEventPayload: 500,
  // A runner's report on its job (P1-25, P1-26).
  InvalidProgress: 400,
  ProgressLimitReached: 409,
  InvalidRunResult: 422,
  RunBranchMissing: 409,
  // An agent's tool call its capability does not cover (ADR 0011).
  CapabilityExpired: 401,
  ToolNotAllowed: 403,
  WrongTicket: 403,
  StaleCapability: 409,
  // What an agent hands in through the board's tools.
  InvalidArtifact: 422,
  ArtifactLimitReached: 409,
  InvalidReviewSummary: 422,
  ReviewAlreadyRequested: 409,
  // A person's decision on a review (ADR 0036): only on the commit they saw, while it is open.
  ReviewNotFound: 404,
  TicketNotInReview: 409,
  ReviewClosed: 409,
  ReviewCommitMismatch: 409,
  InvalidReviewComment: 422,
  // The workflow names a review's stage, never a request, so a bad one reaching HTTP is a bug.
  InvalidReviewStage: 500,
  // Like lease durations, capability lifetimes come from configuration, never from a request.
  InvalidCapabilityLifetime: 500,
  // A runner asks for the other kind of job's work, such as a planner's job's ticket.
  WrongJobKind: 409,
  // Briefs and their plans (ADR 0037). A person decides on the latest proposal only, while the
  // brief is open; a planner's run succeeds only once it proposed a plan.
  InvalidBriefText: 422,
  RepositoryNotReady: 409,
  BriefNotFound: 404,
  PlanProposalNotFound: 404,
  InvalidPlan: 422,
  BriefDecided: 409,
  ProposalSuperseded: 409,
  InvalidPlanRejectionReason: 422,
  PlanNotProposed: 409,
  // Engines and agent profiles (ADR 0043). An edit names the revision it was made from.
  InvalidEngineName: 422,
  InvalidAgentProfile: 422,
  InvalidRunLimits: 422,
  AgentProfileChanged: 412,
  // What members read about runs (ADR 0038).
  RunNotFound: 404,
  // Importing a repository (ADR 0051).
  ImportRefused: 422,
  // Answered as a request that does not match its schema, so that nothing of it is stored.
  InvalidRepositoryUrl: 400,
  // The allowed hosts come from configuration, never from a request.
  InvalidImportHosts: 500,
  ImportInProgress: 409,
  RepositoryAlreadyReady: 409,
  ProjectNotImported: 409,
} as const satisfies Record<LiteralCodes<KnownDomainError['code']>, number>;

function pathOf(request: FastifyRequest): string {
  const queryStart = request.url.indexOf('?');
  return queryStart === -1 ? request.url : request.url.slice(0, queryStart);
}

/** `InvalidTransition` becomes `Invalid transition`. */
function titleFromCode(code: string): string {
  const words = code.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A problem with no more specific type than its HTTP status (RFC 9457, section 4.2.1). */
export function httpProblem(request: FastifyRequest, status: number, detail: string): Problem {
  return {
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail,
    instance: pathOf(request),
    request_id: request.id,
  };
}

/** The problem for an expected domain failure, carrying its stable code and its fields. */
export function domainProblem(request: FastifyRequest, error: KnownDomainError): Problem {
  const { code, message, ...fields } = error;
  return {
    ...fields,
    type: `urn:crewboard:problem:${code}`,
    title: titleFromCode(code),
    status: statusByCode[error.code],
    detail: message,
    instance: pathOf(request),
    request_id: request.id,
    code,
  };
}

/** The status for each failure the server detects itself, outside the domain and the kernel. */
const serverStatusByCode = {
  Unauthenticated: 401,
  OrganizationRequired: 400,
  OrganizationMismatch: 400,
  NotAMember: 403,
  OriginNotAllowed: 403,
  IdempotencyKeyRequired: 400,
  UnfingerprintableBody: 400,
  IdempotencyKeyReused: 422,
  IdempotencyKeyInFlight: 409,
  InvalidFeedPosition: 400,
  InvalidCursor: 400,
  // A job's repository (ADR 0028). Its base commit must be on main; building it is capped.
  BaseCommitUnavailable: 409,
  BundleBuildsBusy: 503,
  BundleBuildTimedOut: 503,
  // A run's branch (ADR 0029): checked before it is written, capped in size and in git work.
  RunBranchRefused: 422,
  RunBranchTooLarge: 413,
  RunBranchImportBusy: 503,
  RunBranchImportTimedOut: 503,
  // An agent's MCP request (ADR 0031), refused before any tool runs.
  InvalidCapability: 401,
  TooManyToolCalls: 429,
  // Over a per-client or per-session rate limit, and a person without the role (ADR 0041).
  TooManyRequests: 429,
  AdminRequired: 403,
  // An edit without the revision it was made from (ADR 0043).
  IfMatchRequired: 428,
  // A review's diff (ADR 0036): computed with git, capped in time and sharing the git slots.
  ReviewDiffUnavailable: 409,
  ReviewDiffBusy: 503,
  ReviewDiffTimedOut: 503,
  // Any file sent as a request's body, whose sender went quiet.
  UploadStalled: 408,
  // An uploaded repository (ADR 0051): capped in size, and in how many arrive at once.
  ImportTooLarge: 413,
  ImportUploadsBusy: 503,
  // Downloading a project or a run's work (ADR 0052): runners' git work goes first.
  RunHasNoWork: 404,
  ExportBusy: 503,
  ExportTimedOut: 503,
} as const;

export type ServerProblemCode = keyof typeof serverStatusByCode;

/** The problem for a failure the server detects itself, carrying its stable code. */
export function serverProblem(
  request: FastifyRequest,
  code: ServerProblemCode,
  detail: string,
): Problem {
  return {
    type: `urn:crewboard:problem:${code}`,
    title: titleFromCode(code),
    status: serverStatusByCode[code],
    detail,
    instance: pathOf(request),
    request_id: request.id,
    code,
  };
}

/** Sends a problem response. */
export function sendProblem(reply: FastifyReply, problem: Problem): FastifyReply {
  return reply.code(problem.status).type(problemContentType).send(problem);
}

/** Sends a use case's result: its value on success, or the problem for its domain error. */
export function sendResult(
  request: FastifyRequest,
  reply: FastifyReply,
  result: Result<unknown, KnownDomainError>,
  successStatus = 200,
): FastifyReply {
  return result.ok
    ? reply.code(successStatus).send(result.value)
    : sendProblem(reply, domainProblem(request, result.error));
}

/**
 * Thrown by a write handler for a temporary refusal, such as git work the server cannot take on
 * now. The write's transaction and idempotency record roll back, so a retry under the same key
 * runs again rather than replaying the refusal; the error handler answers 503 with Retry-After.
 */
export class RetryLater extends Error {
  override readonly name = 'RetryLater';
  readonly code: Extract<ServerProblemCode, 'RunBranchImportBusy' | 'RunBranchImportTimedOut'>;
  readonly retryAfterSeconds: number;

  constructor(code: RetryLater['code'], detail: string, retryAfterSeconds: number) {
    super(detail);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
