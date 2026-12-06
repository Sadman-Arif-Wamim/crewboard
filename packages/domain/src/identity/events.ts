import type { OrgId, UserId } from '@crewboard/kernel';
import type { MembershipRole } from './sign-up.ts';

/**
 * One fact sign-up records in the new organization's event log. Payloads hold IDs only, never
 * names, so erasing a person never means rewriting history (ADR 0009).
 */
interface EventOf<Type extends string, Payload> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: Payload;
}

export type OrganizationCreated = EventOf<
  'OrganizationCreated',
  { readonly orgId: OrgId; readonly createdBy: UserId }
>;
export type MemberAdded = EventOf<
  'MemberAdded',
  { readonly orgId: OrgId; readonly userId: UserId; readonly role: MembershipRole }
>;

export type IdentityEvent = OrganizationCreated | MemberAdded;
