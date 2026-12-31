import { queryOptions } from '@tanstack/react-query';
import type { Api } from './api.ts';

export function membersQueryKey(organizationId: string) {
  return ['members', organizationId] as const;
}

export function formerMembersQueryKey(organizationId: string) {
  return ['former-members', organizationId] as const;
}

/** Everyone in the organization. Kept for a minute, since most pages name people. */
export function membersQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: membersQueryKey(organizationId),
    queryFn: () => api.members(organizationId),
    staleTime: 60_000,
  });
}

/** Everyone who left the organization, so that history can still name them. */
export function formerMembersQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: formerMembersQueryKey(organizationId),
    queryFn: () => api.formerMembers(organizationId),
    staleTime: 60_000,
  });
}
