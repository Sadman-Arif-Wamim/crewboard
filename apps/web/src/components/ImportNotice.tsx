import { useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { importNotice } from '../repository-import.ts';
import { runnersQuery } from '../runners.ts';

/** What an import leaves out, and whether the organization's runners install dependencies. */
export function ImportNotice({ organizationId }: { readonly organizationId: string }) {
  const { api } = useRouteContext({ from: '__root__' });
  const runners = useQuery(runnersQuery(api, organizationId));
  return <p>{importNotice(runners.data)}</p>;
}
