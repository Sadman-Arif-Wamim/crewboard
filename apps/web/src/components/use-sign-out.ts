import { useMutation } from '@tanstack/react-query';
import { useNavigate, useRouteContext } from '@tanstack/react-router';
import { meQueryKey, type MeResult } from '../api.ts';

/** Ends the session, forgets who was signed in, and returns to the sign-in page. */
export function useSignOut() {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (organizationId: string) => api.signOut(organizationId),
    onSuccess: async () => {
      queryClient.setQueryData<MeResult>(meQueryKey, { kind: 'signed-out' });
      await navigate({ to: '/sign-in' });
    },
  });
}
