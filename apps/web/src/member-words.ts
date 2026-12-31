import type { Refusal } from './api.ts';
import type { OrganizationRole } from './organization.ts';

/** A member as the dialogs show them. The name is their own: untrusted, and only ever text. */
export interface MemberInDialog {
  readonly id: string;
  readonly display_name: string;
  readonly role: OrganizationRole;
  readonly joined_at: string;
}

/** What a person is about to change about a member. Leaving is about the person themselves. */
export type MemberChange =
  | {
      readonly kind: 'role';
      readonly member: MemberInDialog;
      readonly to: OrganizationRole;
      /** They are changing their own role. */
      readonly isSelf: boolean;
    }
  | { readonly kind: 'remove'; readonly member: MemberInDialog }
  | { readonly kind: 'leave'; readonly member: MemberInDialog };

/** The day a member joined, for people, in their own time zone unless told otherwise. */
export function joinedOn(
  iso: string,
  options: { readonly locale?: string; readonly timeZone?: string } = {},
): string {
  return new Intl.DateTimeFormat(options.locale, {
    dateStyle: 'medium',
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
  }).format(new Date(iso));
}

/**
 * Whether a refusal says that the change was made already. The SDK sends a call again when its
 * answer is lost, and by then a person who left is no member, and one who gave up being an admin
 * may no longer change roles.
 */
export function isDoneAlready(change: MemberChange, refusal: Refusal): boolean {
  switch (change.kind) {
    case 'role':
      return change.isSelf && change.to === 'member' && refusal.code === 'AdminRequired';
    case 'remove':
      return refusal.code === 'MemberNotFound';
    case 'leave':
      return refusal.code === 'NotAMember' || refusal.code === 'MemberNotFound';
  }
}

/** Why a change was refused, for the person who asked for it. */
export function memberRefusalWords(refusal: Refusal): string {
  switch (refusal.code ?? '') {
    case 'LastAdmin':
      return 'The organization needs at least one admin. Make someone else an admin first.';
    case 'AdminRequired':
      return 'Only an admin can do this, and you no longer are one.';
    case 'NotAMember':
      return 'You no longer belong to this organization.';
    case 'MemberNotFound':
      return 'They no longer belong to this organization.';
    default:
      return 'That couldn’t be saved. Try again.';
  }
}
