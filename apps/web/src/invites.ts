import { queryOptions } from '@tanstack/react-query';
import type { Api, Refusal } from './api.ts';

export function invitesQueryKey(organizationId: string) {
  return ['invites', organizationId] as const;
}

/** The organization's open invites, which only its admins may read. */
export function invitesQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: invitesQueryKey(organizationId),
    queryFn: () => api.invites(organizationId),
  });
}

/** Why an invite was not made or revoked, for the admin who asked for it. */
export function inviteRefusalWords(refusal: Refusal): string {
  switch (refusal.code ?? '') {
    case 'TooManyInvites':
      return 'There are 20 open invites, which is the most there can be. Revoke one first.';
    case 'AdminRequired':
      return 'Only an admin can do this, and you no longer are one.';
    case 'NotAMember':
      return 'You no longer belong to this organization.';
    default:
      return 'That couldn’t be saved. Try again.';
  }
}
