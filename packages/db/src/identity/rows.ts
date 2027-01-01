// Turns identity rows into domain values. Rows come from tables only crewboard writes, so a value
// that does not parse is a bug or corruption, never a client error, and throws.
import type { OrganizationMembership, Person } from '@crewboard/app';
import {
  knownTransports,
  parseDisplayName,
  parseOrganizationName,
  type Ceremony,
  type Challenge,
  type DisplayName,
  type MembershipRole,
  type OrganizationName,
  type Passkey,
  type Session,
} from '@crewboard/domain';
import {
  ChallengeId,
  OrgId,
  PasskeyId,
  SessionId,
  UserId,
  type IdKind,
  type Result,
} from '@crewboard/kernel';
import {
  bytesField,
  dateField,
  integerField,
  nullableDateField,
  nullableStringField,
  stringArrayField,
  stringField,
} from '../rows.ts';

function valueOf<T>(result: Result<T, { readonly message: string }>, column: string): T {
  if (!result.ok) {
    throw new Error(`Stored ${column} is invalid: ${result.error.message}`);
  }
  return result.value;
}

export function idField<Id>(kind: IdKind<Id>, row: unknown, column: string): Id {
  return valueOf(kind.parse(stringField(row, column)), column);
}

export function displayNameField(row: unknown, column: string): DisplayName {
  return valueOf(parseDisplayName(stringField(row, column)), column);
}

export function organizationNameField(row: unknown, column: string): OrganizationName {
  return valueOf(parseOrganizationName(stringField(row, column)), column);
}

export function roleField(row: unknown, column: string): MembershipRole {
  const value = stringField(row, column);
  switch (value) {
    case 'admin':
    case 'member':
      return value;
    default:
      throw new Error(`Stored ${column} is not a role.`);
  }
}

export function personFrom(row: unknown): Person {
  return {
    id: idField(UserId, row, 'id'),
    displayName: displayNameField(row, 'display_name'),
  };
}

export function membershipFrom(row: unknown): OrganizationMembership {
  return {
    orgId: idField(OrgId, row, 'org_id'),
    name: organizationNameField(row, 'name'),
    role: roleField(row, 'role'),
  };
}

export const passkeyColumns =
  'id, user_id, credential_id, public_key, sign_count, transports, created_at, last_used_at';

export function passkeyFrom(row: unknown): Passkey {
  return {
    id: idField(PasskeyId, row, 'id'),
    userId: idField(UserId, row, 'user_id'),
    credentialId: bytesField(row, 'credential_id'),
    publicKey: bytesField(row, 'public_key'),
    signCount: integerField(row, 'sign_count'),
    transports: knownTransports(stringArrayField(row, 'transports')),
    createdAtEpochMs: dateField(row, 'created_at').getTime(),
    lastUsedAtEpochMs: nullableDateField(row, 'last_used_at')?.getTime() ?? null,
  };
}

export const challengeColumns = 'id, challenge, ceremony, user_id, display_name, expires_at';

function ceremonyFrom(row: unknown): Ceremony {
  const ceremony = stringField(row, 'ceremony');
  switch (ceremony) {
    case 'sign-up': {
      const displayName = nullableStringField(row, 'display_name') ?? '';
      return {
        kind: 'sign-up',
        userId: idField(UserId, row, 'user_id'),
        displayName: valueOf(parseDisplayName(displayName), 'display_name'),
      };
    }
    case 'sign-in':
      return { kind: 'sign-in' };
    case 'add-passkey':
      return { kind: 'add-passkey', userId: idField(UserId, row, 'user_id') };
    default:
      throw new Error('Stored ceremony is not a ceremony.');
  }
}

export function challengeFrom(row: unknown): Challenge {
  return {
    id: idField(ChallengeId, row, 'id'),
    bytes: bytesField(row, 'challenge'),
    ceremony: ceremonyFrom(row),
    expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
  };
}

/** The columns of a session that is not revoked, whose passkey is therefore never null. */
export const sessionColumns = 'id, user_id, passkey_id, created_at, last_seen_at, expires_at';

export function sessionFrom(row: unknown): Session {
  return {
    id: idField(SessionId, row, 'id'),
    userId: idField(UserId, row, 'user_id'),
    passkeyId: idField(PasskeyId, row, 'passkey_id'),
    createdAtEpochMs: dateField(row, 'created_at').getTime(),
    lastSeenAtEpochMs: dateField(row, 'last_seen_at').getTime(),
    expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
  };
}
