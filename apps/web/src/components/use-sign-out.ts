import { useMutation } from '@tanstack/react-query';
import { useNavigate, useRouteContext } from '@tanstack/react-router';
import { meQueryKey, type MeResult } from '../api.ts';

/**
 * Ends the session and forgets who was signed in. Then returns to the sign-in page, unless the page
 * stays and lets someone else sign in on it.
 */
export function useSignOut({ staysHere = false }: { readonly staysHere?: boolean } = {}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: async () => {
      queryClient.setQueryData<MeResult>(meQueryKey, { kind: 'signed-out' });
      if (!staysHere) {
        await navigate({ to: '/sign-in' });
      }
    },
  });
}
