import type { QueryClient } from '@tanstack/react-query';
import {
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  redirect,
} from '@tanstack/react-router';
import { meQuery, type Api } from './api.ts';
import { labelsInSearch, parseSearch, stringifySearch } from './board-filter.ts';
import { readSetting, settingKeys } from './browser-storage.ts';
import { AppShell } from './components/AppShell.tsx';
import { TicketPanel } from './components/TicketPanel.tsx';
import { readInviteToken, rememberInviteToken } from './invite-link.ts';
import { chooseOrganization } from './organization.ts';
import { projectsQuery } from './projects.ts';
import { AgentsPage } from './pages/AgentsPage.tsx';
import { BoardPage } from './pages/BoardPage.tsx';
import { BriefPage } from './pages/BriefPage.tsx';
import { ChooseOrganizationPage } from './pages/ChooseOrganizationPage.tsx';
import { ErrorPage, NotFoundPage } from './pages/ErrorPages.tsx';
import { JoinPage } from './pages/JoinPage.tsx';
import { MembersPage } from './pages/MembersPage.tsx';
import { ProjectPage } from './pages/ProjectPage.tsx';
import { RunPage } from './pages/RunPage.tsx';
import { SignInPage } from './pages/SignInPage.tsx';
import { destinationOf, safeRedirectPath } from './redirect.ts';

export interface RouterContext {
  readonly queryClient: QueryClient;
  readonly api: Api;
}

/** Search parameters of the pages that send people on once they are done. */
interface RedirectSearch {
  readonly redirect?: string | undefined;
}

/**
 * Always sets `redirect`, to `undefined` when it is unsafe: the router merges a route's
 * validated search over the raw one, so leaving the key out would keep the raw value.
 */
function validateRedirectSearch(search: Record<string, unknown>): RedirectSearch {
  return { redirect: safeRedirectPath(search['redirect'], window.location.origin) };
}

/** The labels a project's board is filtered by. Its tickets' panels keep them. */
interface ProjectSearch {
  readonly label?: string[] | undefined;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
  notFoundComponent: NotFoundPage,
  errorComponent: ErrorPage,
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  validateSearch: validateRedirectSearch,
  beforeLoad: async ({ context, search }) => {
    const signedIn = await context.queryClient.query(meQuery(context.api));
    if (signedIn.kind === 'signed-in') {
      throw redirect({ href: destinationOf(search.redirect, window.location.origin) });
    }
  },
  component: SignInPage,
});

/**
 * Where an invite's link leads, signed in or not. It is no child of the pages that need a session:
 * those put the address, and so the link's token, into the sign-in page's own address.
 */
const joinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/join',
  beforeLoad: ({ location }) => {
    if (location.hash !== '') {
      rememberInviteToken(location.hash);
      // Takes the token out of the address bar and this tab's history, before anything is loaded.
      throw redirect({ to: '/join', replace: true });
    }
    return { inviteToken: readInviteToken() };
  },
  component: JoinPage,
});

/** Everything below needs a session; visitors without one go to the sign-in page. */
const signedInRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: '_signed-in',
  beforeLoad: async ({ context, location }) => {
    const signedIn = await context.queryClient.query(meQuery(context.api));
    if (signedIn.kind === 'signed-out') {
      throw redirect({ to: '/sign-in', search: { redirect: location.href } });
    }
    return { me: signedIn.me };
  },
  component: Outlet,
});

const chooseOrganizationRoute = createRoute({
  getParentRoute: () => signedInRoute,
  path: '/choose-organization',
  validateSearch: validateRedirectSearch,
  component: ChooseOrganizationPage,
});

/** The board's pages act for one organization; someone in several picks it first. */
const workspaceRoute = createRoute({
  getParentRoute: () => signedInRoute,
  id: '_workspace',
  beforeLoad: ({ context, location }) => {
    const choice = chooseOrganization(
      context.me.organizations,
      readSetting(settingKeys.organization),
    );
    if (choice.kind === 'choose') {
      throw redirect({ to: '/choose-organization', search: { redirect: location.href } });
    }
    return { organization: choice.organization };
  },
  component: AppShell,
});

const indexRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/board' });
  },
});

/** The board opens the organization's first project; with none yet, it offers to create one. */
const boardRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/board',
  beforeLoad: async ({ context }) => {
    const projects = await context.queryClient.query(
      projectsQuery(context.api, context.organization.id),
    );
    const [first] = projects;
    if (first !== undefined) {
      throw redirect({ to: '/projects/$projectId', params: { projectId: first.id } });
    }
  },
  component: BoardPage,
});

const projectRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/projects/$projectId',
  validateSearch: (search: Record<string, unknown>): ProjectSearch => ({
    label: labelsInSearch(search['label']),
  }),
  component: ProjectPage,
});

/** A ticket's panel, over its project's board, so it can be linked and reloaded. */
const ticketRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/tickets/$ticketId',
  component: TicketPanel,
});

/** A brief and its plan, a page of its own so a person can come back to decide. */
const briefRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/projects/$projectId/briefs/$briefId',
  component: BriefPage,
});

/** A run's jobs and live session, for a ticket's run or a brief's planner. */
const runRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/runs/$runId',
  component: RunPage,
});

const agentsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/agents',
  component: AgentsPage,
});

const membersRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/members',
  component: MembersPage,
});

const routeTree = rootRoute.addChildren([
  signInRoute,
  joinRoute,
  signedInRoute.addChildren([
    chooseOrganizationRoute,
    workspaceRoute.addChildren([
      indexRoute,
      boardRoute,
      projectRoute.addChildren([ticketRoute]),
      briefRoute,
      runRoute,
      agentsRoute,
      membersRoute,
    ]),
  ]),
]);

export function createAppRouter(context: RouterContext) {
  return createRouter({ routeTree, context, defaultPreload: false, parseSearch, stringifySearch });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
