import { OrgId, type Clock, type IdGenerator, type UserId } from '@crewboard/kernel';
import type { Ceremony } from './challenge.ts';
import type { IdentityEvent } from './events.ts';
import { parseOrganizationName, type DisplayName, type OrganizationName } from './names.ts';
import { newPasskey, type Passkey, type RegisteredCredential } from './passkey.ts';

/** What a member may do in an organization. */
export type MembershipRole = 'owner' | 'admin' | 'member';

/** Everything sign-up creates, written in one transaction. */
export interface SignUpDecision {
  readonly user: {
    readonly id: UserId;
    readonly displayName: DisplayName;
    readonly createdAtEpochMs: number;
  };
  readonly organization: { readonly id: OrgId; readonly name: OrganizationName };
  readonly membership: {
    readonly orgId: OrgId;
    readonly userId: UserId;
    readonly role: 'owner';
  };
  readonly passkey: Passkey;
  /** Recorded in the new organization's event log. */
  readonly events: readonly IdentityEvent[];
}

export interface SignUpDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

/** Display names and organization names follow the same rules, so this never fails. */
function organizationNameFrom(displayName: DisplayName): OrganizationName {
  const name = parseOrganizationName(displayName);
  if (!name.ok) {
    throw new Error('A valid display name is always a valid organization name.');
  }
  return name.value;
}

/**
 * Decides what a sign-up creates: the person the challenge was issued for, their first passkey,
 * and their first organization, which they own. Without a name of its own, the organization is
 * named after the person.
 */
export function decideSignUp(
  deps: SignUpDeps,
  input: {
    readonly ceremony: Extract<Ceremony, { readonly kind: 'sign-up' }>;
    readonly organizationName: OrganizationName | undefined;
    readonly credential: RegisteredCredential;
  },
): SignUpDecision {
  const now = deps.clock.nowEpochMs();
  const userId = input.ceremony.userId;
  const orgId = OrgId.generate(deps.ids);
  return {
    user: { id: userId, displayName: input.ceremony.displayName, createdAtEpochMs: now },
    organization: {
      id: orgId,
      name: input.organizationName ?? organizationNameFrom(input.ceremony.displayName),
    },
    membership: { orgId, userId, role: 'owner' },
    passkey: newPasskey(deps, userId, input.credential),
    events: [
      {
        type: 'OrganizationCreated',
        version: 1,
        occurredAtEpochMs: now,
        payload: { orgId, createdBy: userId },
      },
      {
        type: 'MemberAdded',
        version: 1,
        occurredAtEpochMs: now,
        payload: { orgId, userId, role: 'owner' },
      },
    ],
  };
}
