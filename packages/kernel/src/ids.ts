import type { Brand } from './brand.ts';
import type { DomainError } from './errors.ts';
import type { IdGenerator } from './ports.ts';
import { err, ok, type Result } from './result.ts';

/** A lowercase UUIDv7 string. */
export type Uuid = Brand<string, 'Uuid'>;

/** Input that is not a valid identifier of the expected kind. */
export interface InvalidId extends DomainError<'InvalidId'> {
  /** The kind that was expected, such as `TicketId`. */
  readonly idKind: string;
}

const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parseAs<Id extends string>(idKind: string, input: unknown): Result<Id, InvalidId> {
  if (typeof input === 'string' && uuidV7Pattern.test(input)) {
    // Safe: the pattern above is the definition of every identifier kind.
    return ok(input as Id);
  }
  return err({
    code: 'InvalidId',
    message: `Not a valid ${idKind}: expected a lowercase UUIDv7.`,
    idKind,
  });
}

/** Parses a lowercase UUIDv7. */
export function parseUuid(input: unknown): Result<Uuid, InvalidId> {
  return parseAs('Uuid', input);
}

/** The parser and generator for one kind of identifier; together they are the only way to create one. */
export interface IdKind<Id> {
  /** Parses untrusted input into this kind of identifier. */
  readonly parse: (input: unknown) => Result<Id, InvalidId>;
  /** Creates a new identifier of this kind. */
  readonly generate: (ids: IdGenerator) => Id;
}

function defineId<Name extends string>(name: Name): IdKind<Brand<string, Name>> {
  const parse = (input: unknown): Result<Brand<string, Name>, InvalidId> => parseAs(name, input);
  return {
    parse,
    generate: (ids) => {
      const id = parse(ids.next());
      if (!id.ok) {
        throw new Error(`The IdGenerator produced an invalid ${name}.`);
      }
      return id.value;
    },
  };
}

/** Identifies an organization, the tenant that owns everything else. */
export type OrgId = Brand<string, 'OrgId'>;
export const OrgId: IdKind<OrgId> = defineId('OrgId');

/** Identifies a person. */
export type UserId = Brand<string, 'UserId'>;
export const UserId: IdKind<UserId> = defineId('UserId');

/** Identifies a project. */
export type ProjectId = Brand<string, 'ProjectId'>;
export const ProjectId: IdKind<ProjectId> = defineId('ProjectId');

/** Identifies one attempt to import a repository into a project. */
export type ImportId = Brand<string, 'ImportId'>;
export const ImportId: IdKind<ImportId> = defineId('ImportId');

/** Identifies a ticket. */
export type TicketId = Brand<string, 'TicketId'>;
export const TicketId: IdKind<TicketId> = defineId('TicketId');

/** Identifies one run of an agent on a pipeline stage. */
export type RunId = Brand<string, 'RunId'>;
export const RunId: IdKind<RunId> = defineId('RunId');

/** Identifies one attempt at one stage of a ticket's pipeline, the work a runner claims. */
export type StageJobId = Brand<string, 'StageJobId'>;
export const StageJobId: IdKind<StageJobId> = defineId('StageJobId');

/** Identifies a lease on a pipeline stage. */
export type LeaseId = Brand<string, 'LeaseId'>;
export const LeaseId: IdKind<LeaseId> = defineId('LeaseId');

/** Identifies a runner, the process that holds leases and runs agents on stages. */
export type RunnerId = Brand<string, 'RunnerId'>;
export const RunnerId: IdKind<RunnerId> = defineId('RunnerId');

/** Identifies one request of a runner to pair with an organization. */
export type RunnerPairingId = Brand<string, 'RunnerPairingId'>;
export const RunnerPairingId: IdKind<RunnerPairingId> = defineId('RunnerPairingId');

/** Identifies one passkey a person registered. */
export type PasskeyId = Brand<string, 'PasskeyId'>;
export const PasskeyId: IdKind<PasskeyId> = defineId('PasskeyId');

/** Identifies one signed-in session of a person. */
export type SessionId = Brand<string, 'SessionId'>;
export const SessionId: IdKind<SessionId> = defineId('SessionId');

/** Identifies one WebAuthn challenge, issued for a single sign-up, sign-in or added passkey. */
export type ChallengeId = Brand<string, 'ChallengeId'>;
export const ChallengeId: IdKind<ChallengeId> = defineId('ChallengeId');

/** Identifies one invite to join an organization. It is no secret: the token in the link is. */
export type InviteId = Brand<string, 'InviteId'>;
export const InviteId: IdKind<InviteId> = defineId('InviteId');

/** Identifies one document an agent attached to its run. */
export type ArtifactId = Brand<string, 'ArtifactId'>;
export const ArtifactId: IdKind<ArtifactId> = defineId('ArtifactId');

/** Identifies one review a ticket's pipeline opened for a person's decision. */
export type ReviewId = Brand<string, 'ReviewId'>;
export const ReviewId: IdKind<ReviewId> = defineId('ReviewId');

/** Identifies one brief: what a person asked for, which a planner turns into a plan. */
export type BriefId = Brand<string, 'BriefId'>;
export const BriefId: IdKind<BriefId> = defineId('BriefId');

/** Identifies one plan a planner proposed for a brief. */
export type PlanProposalId = Brand<string, 'PlanProposalId'>;
export const PlanProposalId: IdKind<PlanProposalId> = defineId('PlanProposalId');

/** Identifies one event in an organization's event log. */
export type EventId = Brand<string, 'EventId'>;
export const EventId: IdKind<EventId> = defineId('EventId');
