import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useRouteContext } from '@tanstack/react-router';
import { useEffect, useMemo, useRef } from 'react';
import {
  formerMembersQuery,
  formerMembersQueryKey,
  membersQuery,
  membersQueryKey,
} from '../members.ts';
import { namesOf, unknownPeople, type NameOf } from '../people.ts';

const workspace = getRouteApi('/_signed-in/_workspace');
const nobody: readonly never[] = [];

/**
 * Names the organization's people by ID. `shown` are the IDs on the page: when the lists name one of
 * them not, they are read again, once for each such person.
 */
export function useNames(shown: readonly string[]): NameOf {
  const { organization, me } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  const queryClient = useQueryClient();
  const members = useQuery(membersQuery(api, organization.id));
  const formerMembers = useQuery(formerMembersQuery(api, organization.id));
  const present = members.data ?? nobody;
  const left = formerMembers.data ?? nobody;

  const askedFor = useRef(new Set<string>());
  const areRead = members.data !== undefined && formerMembers.data !== undefined;
  const missing = areRead ? unknownPeople(shown, me.user.id, present, left).join(' ') : '';
  useEffect(() => {
    const news = missing.split(' ').filter((id) => id !== '' && !askedFor.current.has(id));
    if (news.length > 0) {
      news.forEach((id) => askedFor.current.add(id));
      void queryClient.invalidateQueries({ queryKey: membersQueryKey(organization.id) });
      void queryClient.invalidateQueries({ queryKey: formerMembersQueryKey(organization.id) });
    }
  }, [missing, organization.id, queryClient]);

  return useMemo(() => namesOf(me.user.id, present, left), [me.user.id, present, left]);
}
