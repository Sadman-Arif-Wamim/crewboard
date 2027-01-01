import type { CrewboardClient, paths } from '@crewboard/sdk';
import { queryOptions } from '@tanstack/react-query';
import type { TicketsSnapshot } from './live-board.ts';
import { parseEventSeq } from './live-feed.ts';

type JsonOf<T> = T extends { content: { 'application/json': infer Body } } ? Body : never;

export type Me = JsonOf<paths['/v1/me']['get']['responses'][200]>;
type SignUpBody = NonNullable<
  paths['/v1/auth/sign-up']['post']['requestBody']
>['content']['application/json'];
type SignInBody = NonNullable<
  paths['/v1/auth/sign-in']['post']['requestBody']
>['content']['application/json'];
export type RegistrationCredential = SignUpBody['credential'];
export type AuthenticationCredential = SignInBody['credential'];

export interface CeremonyOptions {
  readonly challengeId: string;
  readonly publicKey: Readonly<Record<string, unknown>>;
}

export type Project = JsonOf<
  paths['/v1/orgs/{org_id}/projects']['get']['responses'][200]
>['items'][number];
export type ProjectImport = NonNullable<Project['import']>;
export type ImportAttempt = NonNullable<ProjectImport['attempt']>;
export type ProjectSummary = JsonOf<
  paths['/v1/orgs/{org_id}/projects/{project_id}/summary']['get']['responses'][200]
>;
export type Seed = JsonOf<paths['/v1/seeds']['get']['responses'][200]>['items'][number];
export type Ticket = JsonOf<
  paths['/v1/orgs/{org_id}/projects/{project_id}/tickets']['get']['responses'][200]
>['items'][number];
export type TicketEvent = JsonOf<
  paths['/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/events']['get']['responses'][200]
>['items'][number];

export type ReviewSnapshot = JsonOf<
  paths['/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/review']['get']['responses'][200]
>;
export type Review = ReviewSnapshot['review'];
export type ReviewedRun = NonNullable<ReviewSnapshot['author']>;
export type ReviewDiff = JsonOf<
  paths['/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/diff']['get']['responses'][200]
>;
export type ReviewDiffFile = ReviewDiff['files'][number];

/** Where a review is: its ticket's place, and the review's own ID. */
export interface ReviewPlace {
  readonly organizationId: string;
  readonly projectId: string;
  readonly ticketId: string;
  readonly reviewId: string;
}

/** A person's decision, on exactly the commit the diff named. */
export type ReviewChoice =
  | { readonly kind: 'approve'; readonly commit: string }
  | { readonly kind: 'request-changes'; readonly commit: string; readonly comment: string };

export type BriefSnapshot = JsonOf<
  paths['/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}']['get']['responses'][200]
>;
export type Brief = BriefSnapshot['brief'];
export type PlanProposal = NonNullable<BriefSnapshot['latest_proposal']>;
export type PlannedTicket = PlanProposal['tickets'][number];
export type Run = JsonOf<paths['/v1/orgs/{org_id}/runs/{run_id}']['get']['responses'][200]>;
export type RunJob = Run['jobs'][number];
export type ProgressRecord = JsonOf<
  paths['/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress']['get']['responses'][200]
>['items'][number];
export type ProgressEntry = ProgressRecord['entry'];

/** Where a brief is: its project, and the brief's own ID. */
export interface BriefPlace {
  readonly organizationId: string;
  readonly projectId: string;
  readonly briefId: string;
}

/** What a person asks the planner for. */
export interface NewBrief {
  readonly title: string;
  readonly text: string;
}

/** A person's decision, on exactly the proposal they were shown. */
export type PlanChoice =
  | { readonly kind: 'approve'; readonly proposalId: string }
  | { readonly kind: 'reject'; readonly proposalId: string; readonly reason: string };

/** A page of a project's briefs, newest first, and where the next, older one starts. */
export interface BriefsPage {
  readonly briefs: readonly Brief[];
  readonly nextCursor: string | undefined;
}

/** Where a ticket is. */
export interface TicketPlace {
  readonly organizationId: string;
  readonly projectId: string;
  readonly ticketId: string;
}

/** What a person writes of a ticket: all of it, for creating one and for editing a draft. */
export interface TicketFields {
  readonly title: string;
  readonly description: string;
  readonly lane: Ticket['lane'];
  readonly acceptanceCriteria: readonly string[];
  readonly blockerIds: readonly string[];
}

/** Something read with the seq of the organization's event log it was read at. */
export interface Read<T> {
  readonly value: T;
  readonly seq: number;
}

export type PendingPairing = JsonOf<
  paths['/v1/orgs/{org_id}/runner-pairings']['get']['responses'][200]
>['items'][number];
export type Runner = JsonOf<
  paths['/v1/orgs/{org_id}/runners']['get']['responses'][200]
>['items'][number];

export type Member = JsonOf<
  paths['/v1/orgs/{org_id}/members']['get']['responses'][200]
>['items'][number];
/** Someone who left the organization, by the name they had then. */
export type FormerMember = JsonOf<
  paths['/v1/orgs/{org_id}/former-members']['get']['responses'][200]
>['items'][number];

/** An invite nobody used yet, as the organization's admins see it. It holds no link. */
export type OpenInvite = JsonOf<
  paths['/v1/orgs/{org_id}/invites']['get']['responses'][200]
>['items'][number];
/** What an invite's link is for. Its names are other people's words: only ever text. */
export type Invitation = JsonOf<paths['/v1/invite/lookup']['post']['responses'][200]>;
export type JoinedOrganization = JsonOf<paths['/v1/invite/accept']['post']['responses'][200]>;

/** Which engines may fill each role, the preferred first, and its revision (ADR 0043). */
export type AgentProfile = JsonOf<
  paths['/v1/orgs/{org_id}/agent-profile']['get']['responses'][200]
>;

/** A page of a ticket's history, newest first, and where the next, older one starts. */
export interface TicketHistoryPage {
  readonly events: readonly TicketEvent[];
  readonly nextCursor: string | undefined;
}

/** What the board sends to create a project. No seed means an empty repository. */
export interface NewProject {
  readonly name: string;
  readonly key: string;
  readonly seed: string | undefined;
  /** The person brings its repository next, by upload or address. */
  readonly isImported?: boolean;
}

export type MeResult =
  { readonly kind: 'signed-in'; readonly me: Me } | { readonly kind: 'signed-out' };

/**
 * An answer the board expects and explains to the person, by HTTP status, and by the problem's
 * code and detail when the server sent them.
 */
export interface Refusal {
  readonly kind: 'refused';
  readonly status: number;
  readonly code?: string;
  readonly detail?: string;
}
export type Answer<T> = { readonly kind: 'ok'; readonly value: T } | Refusal;

/** A response the board has no explanation for: a bug or an outage, not a person's mistake. */
export class UnexpectedResponseError extends Error {
  readonly status: number;

  constructor(operation: string, status: number) {
    super(`${operation} answered ${String(status)}.`);
    this.name = 'UnexpectedResponseError';
    this.status = status;
  }
}

/** The code and detail of a problem response body, when it has them. */
function problemFields(error: unknown): { code?: string; detail?: string } {
  if (typeof error !== 'object' || error === null) {
    return {};
  }
  const { code, detail } = error as { code?: unknown; detail?: unknown };
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof detail === 'string' ? { detail } : {}),
  };
}

function answer<T>(
  operation: string,
  result: { readonly data?: T; readonly error?: unknown; readonly response: Response },
  expected: readonly number[],
): Answer<T> {
  if (result.data !== undefined) {
    return { kind: 'ok', value: result.data };
  }
  if (expected.includes(result.response.status)) {
    return { kind: 'refused', status: result.response.status, ...problemFields(result.error) };
  }
  throw new UnexpectedResponseError(operation, result.response.status);
}

function ticketPath({ organizationId, projectId, ticketId }: TicketPlace) {
  return { org_id: organizationId, project_id: projectId, ticket_id: ticketId };
}

function ticketBody(fields: TicketFields) {
  return {
    title: fields.title,
    description: fields.description,
    lane: fields.lane,
    acceptance_criteria: [...fields.acceptanceCriteria],
    blocker_ids: [...fields.blockerIds],
  };
}

/** The seq a read was made at, which the live feed resumes after. */
function seqOf(operation: string, response: Response): number {
  const seq = parseEventSeq(response.headers.get('crewboard-event-seq'));
  if (seq === undefined) {
    throw new Error(`${operation} answered without a valid Crewboard-Event-Seq.`);
  }
  return seq;
}

function ceremonyOptions(body: {
  readonly challenge_id: string;
  readonly public_key: Readonly<Record<string, unknown>>;
}): CeremonyOptions {
  return { challengeId: body.challenge_id, publicKey: body.public_key };
}

/** The calls the board makes. Every one goes through the generated SDK. */
export function createApi(client: CrewboardClient) {
  return {
    async me(): Promise<MeResult> {
      const result = await client.GET('/v1/me');
      if (result.data !== undefined) {
        return { kind: 'signed-in', me: result.data };
      }
      if (result.response.status === 401) {
        return { kind: 'signed-out' };
      }
      throw new UnexpectedResponseError('GET /v1/me', result.response.status);
    },

    async signUpOptions(displayName: string): Promise<Answer<CeremonyOptions>> {
      const result = await client.POST('/v1/auth/sign-up/options', {
        body: { display_name: displayName },
      });
      const options = answer('Starting a sign-up', result, [422, 429]);
      return options.kind === 'ok'
        ? { kind: 'ok', value: ceremonyOptions(options.value) }
        : options;
    },

    async signUp(input: {
      readonly challengeId: string;
      readonly credential: RegistrationCredential;
      readonly organizationName: string | undefined;
    }): Promise<Answer<unknown>> {
      const result = await client.POST('/v1/auth/sign-up', {
        body: {
          challenge_id: input.challengeId,
          credential: input.credential,
          ...(input.organizationName === undefined
            ? {}
            : { organization_name: input.organizationName }),
        },
      });
      return answer('Completing a sign-up', result, [400, 409, 422, 429]);
    },

    /** Completes a sign-up that joins the organization of an invite's link (ADR 0060). */
    async signUpWithInvite(input: {
      readonly challengeId: string;
      readonly credential: RegistrationCredential;
      readonly inviteToken: string;
    }): Promise<Answer<unknown>> {
      const result = await client.POST('/v1/auth/sign-up/invite', {
        body: {
          challenge_id: input.challengeId,
          credential: input.credential,
          token: input.inviteToken,
        },
      });
      return answer('Completing a sign-up', result, [400, 404, 409, 429]);
    },

    async signInOptions(): Promise<Answer<CeremonyOptions>> {
      const result = await client.POST('/v1/auth/sign-in/options');
      const options = answer('Starting a sign-in', result, [429]);
      return options.kind === 'ok'
        ? { kind: 'ok', value: ceremonyOptions(options.value) }
        : options;
    },

    async signIn(input: {
      readonly challengeId: string;
      readonly credential: AuthenticationCredential;
    }): Promise<Answer<unknown>> {
      const result = await client.POST('/v1/auth/sign-in', {
        body: { challenge_id: input.challengeId, credential: input.credential },
      });
      return answer('Completing a sign-in', result, [400, 401, 429]);
    },

    /** Every project of the organization, following the pages to the last. */
    async projects(organizationId: string): Promise<readonly Project[]> {
      const projects: Project[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.GET('/v1/orgs/{org_id}/projects', {
          params: {
            path: { org_id: organizationId },
            query: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
          },
        });
        if (result.data === undefined) {
          throw new UnexpectedResponseError('Listing projects', result.response.status);
        }
        projects.push(...result.data.items);
        cursor = result.data.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return projects;
    },

    /** What a project's main holds, and whether crewboard's pipeline runs its tests. */
    async projectSummary(organizationId: string, projectId: string): Promise<ProjectSummary> {
      const result = await client.GET('/v1/orgs/{org_id}/projects/{project_id}/summary', {
        params: { path: { org_id: organizationId, project_id: projectId } },
      });
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading a project’s summary', result.response.status);
      }
      return result.data;
    },

    /**
     * Every ticket of a project, in the order they were created, read a page at a time, and the
     * seq to open the live feed after. That is the first page's: later pages are read from later
     * snapshots, so the feed may send again a change the board already has, but never misses one.
     */
    async tickets(organizationId: string, projectId: string): Promise<TicketsSnapshot> {
      const tickets: Ticket[] = [];
      let seq: number | undefined;
      let cursor: string | undefined;
      do {
        const result = await client.GET('/v1/orgs/{org_id}/projects/{project_id}/tickets', {
          params: {
            path: { org_id: organizationId, project_id: projectId },
            query: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
          },
        });
        if (result.data === undefined) {
          throw new UnexpectedResponseError('Listing tickets', result.response.status);
        }
        seq ??= parseEventSeq(result.response.headers.get('crewboard-event-seq'));
        if (seq === undefined) {
          throw new Error('Listing tickets answered without a valid Crewboard-Event-Seq.');
        }
        tickets.push(...result.data.items);
        cursor = result.data.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return { tickets, seq };
    },

    /**
     * One ticket, or null if the project has no such ticket. Null rather than undefined:
     * TanStack Query treats a query that resolves to undefined as failed.
     */
    async ticket(
      organizationId: string,
      projectId: string,
      ticketId: string,
    ): Promise<Ticket | null> {
      const result = await client.GET(
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}',
        {
          params: { path: { org_id: organizationId, project_id: projectId, ticket_id: ticketId } },
        },
      );
      if (result.response.status === 404) {
        return null;
      }
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading a ticket', result.response.status);
      }
      return result.data;
    },

    /** One page of a ticket's history, newest first; without a cursor, its newest events. */
    async ticketHistory(
      organizationId: string,
      projectId: string,
      ticketId: string,
      cursor: string | undefined,
    ): Promise<TicketHistoryPage> {
      const result = await client.GET(
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/events',
        {
          params: {
            path: { org_id: organizationId, project_id: projectId, ticket_id: ticketId },
            query: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
          },
        },
      );
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading a ticket’s history', result.response.status);
      }
      return { events: result.data.items, nextCursor: result.data.next_cursor ?? undefined };
    },

    /**
     * A ticket's latest review, with the runs that made and checked its work; null when it was
     * never reviewed.
     */
    async ticketReview(
      organizationId: string,
      projectId: string,
      ticketId: string,
    ): Promise<ReviewSnapshot | null> {
      const result = await client.GET(
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/review',
        {
          params: { path: { org_id: organizationId, project_id: projectId, ticket_id: ticketId } },
        },
      );
      if (result.response.status === 404) {
        return null;
      }
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading a ticket’s review', result.response.status);
      }
      return result.data;
    },

    /**
     * What a review's commit changed. Refused while the server is busy or the commits are gone;
     * the text is untrusted and is only ever shown as text.
     */
    async reviewDiff(place: ReviewPlace): Promise<Answer<ReviewDiff>> {
      const result = await client.GET(
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/diff',
        {
          params: {
            path: {
              org_id: place.organizationId,
              project_id: place.projectId,
              ticket_id: place.ticketId,
              review_id: place.reviewId,
            },
          },
        },
      );
      return answer('Reading a review’s diff', result, [404, 409, 503]);
    },

    /**
     * Records a decision under `idempotencyKey`. Sending the same key again answers what the
     * first request did, so a retry after a lost answer never decides twice.
     */
    async decideReview(
      place: ReviewPlace,
      choice: ReviewChoice,
      idempotencyKey: string,
    ): Promise<Answer<Review>> {
      const params = {
        path: {
          org_id: place.organizationId,
          project_id: place.projectId,
          ticket_id: place.ticketId,
          review_id: place.reviewId,
        },
        header: { 'idempotency-key': idempotencyKey },
      };
      const result =
        choice.kind === 'approve'
          ? await client.POST(
              '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/approve',
              { params, body: { commit: choice.commit } },
            )
          : await client.POST(
              '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/request-changes',
              { params, body: { commit: choice.commit, comment: choice.comment } },
            );
      const decided = answer('Deciding on a review', result, [404, 409, 422]);
      return decided.kind === 'ok' ? { kind: 'ok', value: decided.value.review } : decided;
    },

    /** One page of a project's briefs, newest first; without a cursor, its newest. */
    async briefs(
      organizationId: string,
      projectId: string,
      cursor: string | undefined,
    ): Promise<BriefsPage> {
      const result = await client.GET('/v1/orgs/{org_id}/projects/{project_id}/briefs', {
        params: {
          path: { org_id: organizationId, project_id: projectId },
          query: { limit: 10, ...(cursor === undefined ? {} : { cursor }) },
        },
      });
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Listing briefs', result.response.status);
      }
      return { briefs: result.data.items, nextCursor: result.data.next_cursor ?? undefined };
    },

    /**
     * A brief, the planner's latest proposal and its run, or null if the project has no such
     * brief. Everything the planner wrote is untrusted and is only ever shown as text.
     */
    async brief(place: BriefPlace): Promise<Read<BriefSnapshot> | null> {
      const result = await client.GET('/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}', {
        params: {
          path: {
            org_id: place.organizationId,
            project_id: place.projectId,
            brief_id: place.briefId,
          },
        },
      });
      if (result.response.status === 404) {
        return null;
      }
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading a brief', result.response.status);
      }
      return { value: result.data, seq: seqOf('Reading a brief', result.response) };
    },

    /** Submits a brief under `idempotencyKey`; the same key again answers the first request. */
    async submitBrief(
      organizationId: string,
      projectId: string,
      brief: NewBrief,
      idempotencyKey: string,
    ): Promise<Answer<Brief>> {
      const result = await client.POST('/v1/orgs/{org_id}/projects/{project_id}/briefs', {
        params: {
          path: { org_id: organizationId, project_id: projectId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: { title: brief.title, text: brief.text },
      });
      return answer('Submitting a brief', result, [404, 409, 422]);
    },

    /**
     * Records a decision on exactly the proposal shown, under `idempotencyKey`. Sending the same
     * key again answers what the first request did, so a retry never decides twice.
     */
    async decidePlan(
      place: BriefPlace,
      choice: PlanChoice,
      idempotencyKey: string,
    ): Promise<Answer<Brief>> {
      const params = {
        path: {
          org_id: place.organizationId,
          project_id: place.projectId,
          brief_id: place.briefId,
        },
        header: { 'idempotency-key': idempotencyKey },
      };
      const result =
        choice.kind === 'approve'
          ? await client.POST('/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/approve', {
              params,
              body: { proposal_id: choice.proposalId },
            })
          : await client.POST('/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/reject', {
              params,
              body: { proposal_id: choice.proposalId, reason: choice.reason },
            });
      const decided = answer('Deciding on a plan', result, [404, 409, 422]);
      return decided.kind === 'ok' ? { kind: 'ok', value: decided.value.brief } : decided;
    },

    /** A run and its jobs, or null if the organization has no such run. */
    async run(organizationId: string, runId: string): Promise<Read<Run> | null> {
      const result = await client.GET('/v1/orgs/{org_id}/runs/{run_id}', {
        params: { path: { org_id: organizationId, run_id: runId } },
      });
      if (result.response.status === 404) {
        return null;
      }
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading a run', result.response.status);
      }
      return { value: result.data, seq: seqOf('Reading a run', result.response) };
    },

    async seeds(): Promise<readonly Seed[]> {
      const result = await client.GET('/v1/seeds');
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Listing seeds', result.response.status);
      }
      return result.data.items;
    },

    /**
     * Creates a project under `idempotencyKey`. Sending the same key again, for the same
     * project, answers what the first request did without creating a second one.
     */
    async createProject(
      organizationId: string,
      project: NewProject,
      idempotencyKey: string,
    ): Promise<Answer<Project>> {
      const result = await client.POST('/v1/orgs/{org_id}/projects', {
        params: {
          path: { org_id: organizationId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: {
          name: project.name,
          key: project.key,
          ...(project.seed === undefined ? {} : { seed: project.seed }),
          ...(project.isImported === true ? { import: true } : {}),
        },
      });
      return answer('Creating a project', result, [409, 422]);
    },

    /**
     * Imports a project's repository from its address, under `idempotencyKey`. Sending the same key
     * again, for the same address, answers what the first request did.
     */
    async importFromUrl(
      organizationId: string,
      projectId: string,
      url: string,
      idempotencyKey: string,
    ): Promise<Answer<ImportAttempt>> {
      const result = await client.POST('/v1/orgs/{org_id}/projects/{project_id}/imports/url', {
        params: {
          path: { org_id: organizationId, project_id: projectId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: { url },
      });
      return answer('Importing a repository', result, [400, 409, 422]);
    },

    /** The requests to pair a runner that may be approved now. Their codes are never listed. */
    async pendingPairings(organizationId: string): Promise<readonly PendingPairing[]> {
      const result = await client.GET('/v1/orgs/{org_id}/runner-pairings', {
        params: { path: { org_id: organizationId } },
      });
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Listing runner requests', result.response.status);
      }
      return result.data.items;
    },

    /** Every runner of the organization, following the pages to the last. */
    async runners(organizationId: string): Promise<readonly Runner[]> {
      const runners: Runner[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.GET('/v1/orgs/{org_id}/runners', {
          params: {
            path: { org_id: organizationId },
            query: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
          },
        });
        if (result.data === undefined) {
          throw new UnexpectedResponseError('Listing runners', result.response.status);
        }
        runners.push(...result.data.items);
        cursor = result.data.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return runners;
    },

    /** Which engines may fill each role in the organization. */
    async agentProfile(organizationId: string): Promise<AgentProfile> {
      const result = await client.GET('/v1/orgs/{org_id}/agent-profile', {
        params: { path: { org_id: organizationId } },
      });
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Reading the agent profile', result.response.status);
      }
      return result.data;
    },

    /** Creates a draft. Nothing starts on it until someone marks it Ready. */
    async createTicket(
      organizationId: string,
      projectId: string,
      fields: TicketFields,
      idempotencyKey: string,
    ): Promise<Answer<Ticket>> {
      const result = await client.POST('/v1/orgs/{org_id}/projects/{project_id}/tickets', {
        params: {
          path: { org_id: organizationId, project_id: projectId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: ticketBody(fields),
      });
      return answer('Creating a ticket', result, [404, 409, 422]);
    },

    /** Replaces a draft's text and blockers, if nobody changed it since `revision` was read. */
    async editTicket(
      place: TicketPlace,
      revision: number,
      fields: TicketFields,
      idempotencyKey: string,
    ): Promise<Answer<Ticket>> {
      const result = await client.PUT(
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}',
        {
          params: {
            path: ticketPath(place),
            header: { 'idempotency-key': idempotencyKey, 'if-match': `"${String(revision)}"` },
          },
          body: ticketBody(fields),
        },
      );
      return answer('Editing a ticket', result, [404, 409, 412, 422]);
    },

    /** Marks a draft Ready, if nobody changed it since `revision` was read. */
    async markTicketReady(
      place: TicketPlace,
      revision: number,
      idempotencyKey: string,
    ): Promise<Answer<Ticket>> {
      const result = await client.POST(
        '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/ready',
        {
          params: {
            path: ticketPath(place),
            header: { 'idempotency-key': idempotencyKey, 'if-match': `"${String(revision)}"` },
          },
        },
      );
      return answer('Marking a ticket Ready', result, [404, 409, 412]);
    },

    /** Puts a label on a ticket, or takes it off, in any state of the ticket. */
    async changeLabel(
      place: TicketPlace,
      change: 'add' | 'remove',
      label: string,
      idempotencyKey: string,
    ): Promise<Answer<Ticket>> {
      const path = '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/labels/{label}';
      const params = {
        path: { ...ticketPath(place), label },
        header: { 'idempotency-key': idempotencyKey },
      };
      const result =
        change === 'add'
          ? await client.PUT(path, { params })
          : await client.DELETE(path, { params });
      return answer('Changing a label', result, [404, 409, 422]);
    },

    /** Replaces the engines, if nobody edited them since `edited.revision` was read. */
    async updateAgentProfile(
      organizationId: string,
      { revision, ...engines }: AgentProfile,
      idempotencyKey: string,
    ): Promise<Answer<AgentProfile>> {
      const result = await client.PUT('/v1/orgs/{org_id}/agent-profile', {
        params: {
          path: { org_id: organizationId },
          header: { 'idempotency-key': idempotencyKey, 'if-match': `"${String(revision)}"` },
        },
        body: engines,
      });
      return answer('Saving the agent profile', result, [403, 412, 422]);
    },

    /** Approves a runner by the code the person typed from its log. */
    async approvePairing(
      organizationId: string,
      pairingId: string,
      code: string,
      idempotencyKey: string,
    ): Promise<Answer<unknown>> {
      const result = await client.POST('/v1/orgs/{org_id}/runner-pairings/{pairing_id}/approve', {
        params: {
          path: { org_id: organizationId, pairing_id: pairingId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: { code },
      });
      return answer('Approving a runner', result, [404, 409, 410, 422]);
    },

    /** Revokes a runner. One revoked already, or never paired, is refused with 404. */
    async revokeRunner(
      organizationId: string,
      runnerId: string,
      idempotencyKey: string,
    ): Promise<Answer<null>> {
      const result = await client.DELETE('/v1/orgs/{org_id}/runners/{runner_id}', {
        params: {
          path: { org_id: organizationId, runner_id: runnerId },
          header: { 'idempotency-key': idempotencyKey },
        },
      });
      if (result.response.status === 204) {
        return { kind: 'ok', value: null };
      }
      const refused = answer('Revoking a runner', result, [404]);
      if (refused.kind === 'ok') {
        throw new UnexpectedResponseError('Revoking a runner', result.response.status);
      }
      return refused;
    },

    /** Everyone in the organization, following the pages to the last. */
    async members(organizationId: string): Promise<readonly Member[]> {
      const members: Member[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.GET('/v1/orgs/{org_id}/members', {
          params: {
            path: { org_id: organizationId },
            query: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
          },
        });
        if (result.data === undefined) {
          throw new UnexpectedResponseError('Listing members', result.response.status);
        }
        members.push(...result.data.items);
        cursor = result.data.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return members;
    },

    /** Everyone who left the organization, following the pages to the last. */
    async formerMembers(organizationId: string): Promise<readonly FormerMember[]> {
      const people: FormerMember[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.GET('/v1/orgs/{org_id}/former-members', {
          params: {
            path: { org_id: organizationId },
            query: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
          },
        });
        if (result.data === undefined) {
          throw new UnexpectedResponseError('Listing who left', result.response.status);
        }
        people.push(...result.data.items);
        cursor = result.data.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return people;
    },

    /** Gives a member another role. The one they have already is answered as if it changed. */
    async changeMemberRole(
      organizationId: string,
      userId: string,
      role: Member['role'],
      idempotencyKey: string,
    ): Promise<Answer<Member>> {
      const result = await client.PUT('/v1/orgs/{org_id}/members/{user_id}/role', {
        params: {
          path: { org_id: organizationId, user_id: userId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: { role },
      });
      return answer('Changing a role', result, [403, 404, 409]);
    },

    /** Removes a member. A person's own ID leaves the organization. */
    async removeMember(
      organizationId: string,
      userId: string,
      idempotencyKey: string,
    ): Promise<Answer<null>> {
      const result = await client.DELETE('/v1/orgs/{org_id}/members/{user_id}', {
        params: {
          path: { org_id: organizationId, user_id: userId },
          header: { 'idempotency-key': idempotencyKey },
        },
      });
      if (result.response.status === 204) {
        return { kind: 'ok', value: null };
      }
      const refused = answer('Removing a member', result, [403, 404, 409]);
      if (refused.kind === 'ok') {
        throw new UnexpectedResponseError('Removing a member', result.response.status);
      }
      return refused;
    },

    /** The organization's open invites, for its admins. There are few, so they come in one answer. */
    async invites(organizationId: string): Promise<readonly OpenInvite[]> {
      const result = await client.GET('/v1/orgs/{org_id}/invites', {
        params: { path: { org_id: organizationId } },
      });
      if (result.data === undefined) {
        throw new UnexpectedResponseError('Listing invites', result.response.status);
      }
      return result.data.items;
    },

    /** Makes an invite. Only the hash of its link's token is sent, never the token. */
    async createInvite(
      organizationId: string,
      tokenHash: string,
      idempotencyKey: string,
    ): Promise<Answer<OpenInvite>> {
      const result = await client.POST('/v1/orgs/{org_id}/invites', {
        params: {
          path: { org_id: organizationId },
          header: { 'idempotency-key': idempotencyKey },
        },
        body: { token_hash: tokenHash },
      });
      return answer('Making an invite', result, [403, 409]);
    },

    async revokeInvite(
      organizationId: string,
      inviteId: string,
      idempotencyKey: string,
    ): Promise<Answer<null>> {
      const result = await client.DELETE('/v1/orgs/{org_id}/invites/{invite_id}', {
        params: {
          path: { org_id: organizationId, invite_id: inviteId },
          header: { 'idempotency-key': idempotencyKey },
        },
      });
      if (result.response.status === 204) {
        return { kind: 'ok', value: null };
      }
      const refused = answer('Revoking an invite', result, [403, 404]);
      if (refused.kind === 'ok') {
        throw new UnexpectedResponseError('Revoking an invite', result.response.status);
      }
      return refused;
    },

    /** What a link is for. The token goes in the body, so no address or log ever holds it. */
    async lookUpInvite(token: string): Promise<Answer<Invitation>> {
      const result = await client.POST('/v1/invite/lookup', { body: { token } });
      return answer('Opening an invite', result, [404, 429]);
    },

    /** Joins as the person signed in. */
    async acceptInvite(token: string): Promise<Answer<JoinedOrganization>> {
      const result = await client.POST('/v1/invite/accept', { body: { token } });
      return answer('Joining an organization', result, [401, 404, 429]);
    },

    /** Signing out names no organization: the person may belong to none. */
    async signOut(): Promise<void> {
      const result = await client.POST('/v1/auth/sign-out');
      // A session that already ended is as signed out as it gets.
      if (!result.response.ok && result.response.status !== 401) {
        throw new UnexpectedResponseError('Signing out', result.response.status);
      }
    },
  };
}

export type Api = ReturnType<typeof createApi>;

export const meQueryKey = ['me'] as const;

/** Whether an error is the server saying nobody is signed in any more. */
export function isSignedOutError(error: unknown): boolean {
  return error instanceof UnexpectedResponseError && error.status === 401;
}

/** Who is signed in. Kept for a minute, so moving between pages does not ask every time. */
export function meQuery(api: Api) {
  return queryOptions({ queryKey: meQueryKey, queryFn: () => api.me(), staleTime: 60_000 });
}
