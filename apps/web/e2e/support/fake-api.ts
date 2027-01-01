import { createHash, randomBytes } from 'node:crypto';
import type { Page, Request, Route } from '@playwright/test';
import type { ProjectSummary } from '../../src/api.ts';
import { answerPlans, isPlanPath, noFakePlans, type FakePlans } from './fake-plans.ts';

// Answers the board's API requests inside the browser, following the server's contract
// (packages/sdk/openapi.json), so the browser tests need no database. Signatures are not
// checked: the server's own tests and the real end-to-end run cover verification.

export interface FakePerson {
  readonly id: string;
  readonly display_name: string;
}

export interface FakeOrganization {
  readonly id: string;
  readonly name: string;
  readonly role: 'admin' | 'member';
}

export interface FakeProject {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly seed: string | null;
  readonly created_at: string;
  repository_status: 'setting_up' | 'ready';
  import: {
    max_bytes: number;
    allowed_hosts: string[];
    attempt: FakeImportAttempt | null;
  } | null;
}

export interface FakeImportAttempt {
  readonly id: string;
  status: 'running' | 'succeeded' | 'failed';
  phase: 'queued' | 'fetching' | 'unpacking' | 'checking' | 'finishing' | null;
  readonly url: string | null;
  bytes: number;
  reason: string | null;
  message: string | null;
  readonly requested_at: string;
  ended_at: string | null;
}

export interface FakeSeed {
  readonly name: string;
  readonly title: string;
  readonly description: string;
}

/** A ticket as the API sends it: the shared fields, plus those of its state. */
export interface FakeTicket {
  readonly id: string;
  readonly key: string;
  readonly project_id: string;
  readonly status: string;
  readonly title: string;
  readonly lane: 'backend' | 'frontend' | 'infra' | 'docs';
  readonly acceptance_criteria: readonly string[];
  readonly labels: readonly string[];
  readonly revision: number;
  readonly blocker_ids: readonly string[];
  readonly [stateField: string]: unknown;
}

/** An event as the API sends it: the envelope, with a payload of IDs only. */
export interface FakeEvent {
  readonly id: string;
  readonly org_id: string;
  readonly seq: number;
  readonly type: string;
  readonly version: number;
  /** Set for one a newer release recorded; its payload is then sent empty. */
  readonly is_known?: false;
  readonly occurred_at: string;
  readonly actor:
    | { readonly kind: 'user'; readonly user_id: string }
    | { readonly kind: 'system'; readonly component: string }
    | { readonly kind: 'runner'; readonly runner_id: string };
  readonly trace_id: string;
  readonly payload: { readonly ticket_id: string; readonly [field: string]: unknown };
}

export interface FakeMember {
  readonly id: string;
  readonly display_name: string;
  role: 'admin' | 'member';
  readonly joined_at: string;
}

/** Someone who left the organization, by the name they had then. */
export interface FakeFormerMember {
  readonly id: string;
  readonly display_name: string;
  readonly left_at: string;
}

/** An open invite of the organization, with the hash of its link's token, which is never sent. */
export interface FakeInvite {
  readonly id: string;
  readonly created_by: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly token_hash: string;
}

/** A link somebody was sent, by its token: the organization it is for, and who made it. */
export interface FakeLink {
  readonly organization: Pick<FakeOrganization, 'id' | 'name'>;
  readonly invited_by: string;
}

/** A request to pair a runner, with the code its log would show; the list never sends it. */
export interface FakePairing {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly requested_at: string;
  readonly expires_at: string;
}

export interface FakeRunner {
  readonly id: string;
  readonly name: string;
  readonly status: 'working' | 'idle' | 'offline';
  /** The stage job it holds a lease on; null unless it is working. */
  readonly current_job: {
    readonly id: string;
    readonly project_id: string;
    readonly ticket_id: string;
    readonly ticket_key: string;
    readonly ticket_title: string;
    readonly stage: string;
    readonly lease_expires_at: string;
  } | null;
  /** The engines it said it can start, by name. */
  readonly engines: readonly string[];
  /** Whether it can download a project's dependencies; null when it never said. */
  readonly downloads_dependencies: boolean | null;
  readonly problem: 'sandbox_outdated' | null;
  readonly last_seen_at: string;
  readonly paired_at: string;
  /** The admin who approved it. */
  readonly approved_by: string;
}

/** Which engines may fill each role, as the API sends it. */
export interface FakeAgentProfile {
  readonly revision: number;
  readonly planner: readonly string[];
  readonly builder: readonly string[];
  readonly qa: readonly string[];
  /** What one run of each role may use. */
  readonly limits: Readonly<Record<'planner' | 'builder' | 'qa', FakeRunLimits>>;
}

export interface FakeRunLimits {
  readonly time_minutes: number;
  readonly steps: number;
  readonly output_mib: number;
}

const fakeLimits: FakeRunLimits = { time_minutes: 60, steps: 300, output_mib: 64 };
export const fakeRoleLimits = { planner: fakeLimits, builder: fakeLimits, qa: fakeLimits };

/** A ticket's review as the API sends it, with the diff the fake answers for it. */
export interface FakeReview {
  readonly id: string;
  readonly ticket_id: string;
  readonly ticket_key: string;
  readonly stage: string;
  status: 'open' | 'decided' | 'closed';
  readonly run_id: string | null;
  readonly commit: string;
  readonly base_commit: string;
  readonly opened_at: string;
  decision: {
    readonly kind: 'approved' | 'changes_requested';
    readonly comment: string | null;
    readonly decided_by: string;
    readonly decided_at: string;
  } | null;
  readonly closed_at: string | null;
  /** The files the diff lists, as the API sends them. */
  readonly files: readonly Readonly<Record<string, unknown>>[];
}

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  /** The query string, with its `?`, or empty. */
  readonly search: string;
  readonly headers: Readonly<Record<string, string>>;
}

interface FakeState {
  person: FakePerson;
  organizations: readonly FakeOrganization[];
  /** Everyone in the organization, besides the person signed in: their role is `organizations`'. */
  otherMembers: FakeMember[];
  formerMembers: FakeFormerMember[];
  /** The organization's open invites. */
  invites: FakeInvite[];
  /** The links that work, by their token. */
  readonly links: Map<string, FakeLink>;
  /** Drops the answer to the next request that joins, as a connection that breaks would. */
  losesNextJoin: boolean;
  signedIn: boolean;
  /** Credential IDs (base64url) the fake server accepts at sign-in. */
  readonly knownCredentials: Set<string>;
  /** Makes every sign-up completion answer 409 PasskeyAlreadyRegistered. */
  passkeyAlreadyRegistered: boolean;
  /** The projects of every organization the person belongs to, in creation order. */
  projects: FakeProject[];
  /** Projects' summaries by project ID; one without has not been read yet. */
  readonly summaries: Map<string, ProjectSummary>;
  readonly seeds: readonly FakeSeed[];
  /** The tickets of every project, in creation order. */
  tickets: FakeTicket[];
  /**
   * The events about tickets, in any order; a ticket's history is those naming it, and the live
   * feed sends those after the position it starts at.
   */
  events: FakeEvent[];
  /** The organization's requests to pair a runner that may be approved. */
  pairings: FakePairing[];
  /** The organization's paired runners, in the order they were paired. */
  runners: FakeRunner[];
  agentProfile: FakeAgentProfile;
  /** Every ticket's reviews, oldest first; a ticket's latest is the last naming it. */
  reviews: FakeReview[];
  /** How long a decision takes to be answered, so a test can see the buttons pending. */
  decisionDelayMs: number;
}

export interface FakeApi {
  readonly state: FakeState;
  readonly requests: RecordedRequest[];
  /** The body of the last sign-up completion, as the board sent it. */
  lastSignUp: Readonly<Record<string, unknown>> | undefined;
  /** Each project creation as the board sent it: its body and its Idempotency-Key. */
  readonly projectCreations: { readonly body: unknown; readonly idempotencyKey: string }[];
  /** The Idempotency-Key of each uploaded repository. */
  readonly uploads: string[];
  /** Each address a repository was to be imported from, with its Idempotency-Key. */
  readonly clones: { readonly body: unknown; readonly idempotencyKey: string }[];
  /** Each decision as the board sent it: the review, its body and its Idempotency-Key. */
  readonly decisions: {
    readonly reviewId: string;
    readonly body: unknown;
    readonly idempotencyKey: string;
  }[];
  /** The answers already given, by Idempotency-Key, replayed as the server does. */
  readonly answered: Map<string, FakeAnswer>;
  /** Briefs, plans, runs and their progress. */
  readonly plans: FakePlans;
  /**
   * Holds every live feed request from now on, unanswered, until the returned function is
   * called. The requests are recorded as they arrive.
   */
  holdFeed(): () => void;
}

export const exampleSeeds: readonly FakeSeed[] = [
  {
    name: 'node-starter',
    title: 'Node.js starter',
    description: 'A small Node.js project with tests and no dependencies.',
  },
];

let projectCount = 0;
let ticketCount = 0;

const fakeTime = '2027-01-15T08:00:00.000Z';
const stateFields: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  draft: {},
  ready: { ready_at: fakeTime },
  in_progress: {
    run_id: '0193a000-0000-7000-8000-00000000b001',
    started_at: fakeTime,
    waiting: null,
  },
  in_qa: { run_id: '0193a000-0000-7000-8000-00000000c001', qa_started_at: fakeTime, waiting: null },
  in_review: { review_requested_at: fakeTime },
  done: { approved_by: 'user-example-1', done_at: fakeTime },
  blocked: { reason: 'Waiting for a decision', blocked_at: fakeTime },
};

let eventCount = 0;

/**
 * An event about a ticket, by the example person unless told otherwise. Each gets the next seq,
 * so events made later are newer.
 */
export function aFakeEvent(
  ticket: Pick<FakeTicket, 'id' | 'project_id'>,
  type: string,
  overrides: {
    readonly payload?: Record<string, unknown>;
    readonly actor?: FakeEvent['actor'];
  } = {},
): FakeEvent {
  eventCount += 1;
  return {
    id: `0193a000-0000-7000-a000-${String(eventCount).padStart(12, '0')}`,
    org_id: 'org-example-1',
    seq: eventCount,
    type,
    version: 1,
    occurred_at: fakeTime,
    actor: overrides.actor ?? { kind: 'user', user_id: 'user-example-1' },
    trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    payload: { project_id: ticket.project_id, ticket_id: ticket.id, ...overrides.payload },
  };
}

/** A ticket of the project in the given state, with that state's fields. */
export function aFakeTicket(
  project: Pick<FakeProject, 'id'>,
  status: keyof typeof stateFields,
  overrides: Partial<FakeTicket> = {},
): FakeTicket {
  ticketCount += 1;
  return {
    id: `0193a000-0000-7000-9000-${String(ticketCount).padStart(12, '0')}`,
    key: `DEMO-${String(ticketCount)}`,
    project_id: project.id,
    status,
    title: `Example ticket ${String(ticketCount)}`,
    description: '',
    lane: 'backend',
    created_at: fakeTime,
    acceptance_criteria: [],
    labels: [],
    revision: 1,
    blocker_ids: [],
    ...stateFields[status],
    ...overrides,
  };
}

/** A project, setting up its repository unless told otherwise. */
export function aFakeProject(overrides: Partial<FakeProject> = {}): FakeProject {
  projectCount += 1;
  return {
    id: `0193a000-0000-7000-8000-${String(projectCount).padStart(12, '0')}`,
    key: `P${String(projectCount)}`,
    name: `Example project ${String(projectCount)}`,
    seed: null,
    created_at: '2027-01-15T08:00:00.000Z',
    repository_status: 'setting_up',
    import: null,
    ...overrides,
  };
}

/** What the API says of a project whose Makefile the default pipeline does not run. */
export function aFakeSummary(changes: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    summary: {
      ...{ commit: 'c0ffee'.padEnd(40, '0'), files: 12, is_partial: false },
      folders: [{ path: 'src/', files: 9, hidden: 0 }],
      ...{ hidden_folders: 0, unnamed_folders: 0, found_install: null, readme: null },
      languages: [{ name: 'Go', percent: 100 }],
      found_test: { command: ['make', 'test'], told_by: 'Makefile' },
      pipeline: { source: 'default', test_commands: [['npm', 'test']], is_cut: false },
    },
    test_advice: {
      kind: 'add_pipeline',
      pipeline_file: { path: '.crewboard/pipeline.json', text: '{\n  "version": 1\n}\n' },
    },
    ...changes,
  };
}

let runnerCount = 0;

/** A request to pair a runner, made a minute ago, that may be approved for 9 more minutes. */
export function aFakePairing(overrides: Partial<FakePairing> = {}): FakePairing {
  runnerCount += 1;
  const now = Date.now();
  return {
    id: `0193a000-0000-7000-b000-${String(runnerCount).padStart(12, '0')}`,
    name: `runner-${String(runnerCount)}`,
    code: 'KDPW7QXM',
    requested_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + 540_000).toISOString(),
    ...overrides,
  };
}

/** A runner, idle with no job and seen just now unless told otherwise. */
export function aFakeRunner(overrides: Partial<FakeRunner> = {}): FakeRunner {
  runnerCount += 1;
  const now = new Date().toISOString();
  return {
    id: `0193a000-0000-7000-c000-${String(runnerCount).padStart(12, '0')}`,
    name: `runner-${String(runnerCount)}`,
    status: 'idle',
    current_job: null,
    engines: ['sim'],
    downloads_dependencies: null,
    problem: null,
    last_seen_at: now,
    paired_at: now,
    approved_by: 'user-example-1',
    ...overrides,
  };
}

let memberCount = 0;

/** Another member of the organization, who joined an hour after it was founded. */
export function aFakeMember(overrides: Partial<FakeMember> = {}): FakeMember {
  memberCount += 1;
  return {
    id: `user-example-other-${String(memberCount)}`,
    display_name: `Example Member ${String(memberCount)}`,
    role: 'member',
    joined_at: '2027-01-15T09:00:00.000Z',
    ...overrides,
  };
}

const examplePerson: FakePerson = { id: 'user-example-1', display_name: 'Ada Example' };
const exampleOrganization: FakeOrganization = {
  id: 'org-example-1',
  name: 'Example Org',
  role: 'admin',
};

function challenge(): string {
  return randomBytes(32).toString('base64url');
}

/** A response as `route.fulfill` takes it. */
interface FakeAnswer {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

function problem(status: number, code: string, detail: string): FakeAnswer {
  return {
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({
      type: 'about:blank',
      title: code,
      status,
      detail,
      request_id: 'example-request',
      code,
    }),
  };
}

function json(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): FakeAnswer {
  return { status, contentType: 'application/json', body: JSON.stringify(body), headers };
}

/** The seq of the organization's latest event: the fake's events are all there is. */
function latestSeq(state: FakeState): number {
  return Math.max(0, ...state.events.map((event) => event.seq));
}

/** `Crewboard-Event-Seq`, as reads of tickets send it. */
function eventSeqHeader(state: FakeState): Readonly<Record<string, string>> {
  return { 'crewboard-event-seq': String(latestSeq(state)) };
}

const feedPath = /^\/v1\/orgs\/([^/]+)\/events\/stream$/;

/** How long the browser waits before reconnecting once the fake ends a stream, in ms. */
const feedRetryMs = 200;

/**
 * The live feed, as server-sent events: every event after `Last-Event-ID`, else after `after`,
 * else after the latest. The fake can't hold a stream open, so it ends each one and the browser
 * reconnects by itself, sending `Last-Event-ID` when it has received an event.
 */
function readFeed(state: FakeState, request: Request, organizationId: string): FakeAnswer {
  if (!state.signedIn) {
    return problem(401, 'Unauthenticated', 'Nobody is signed in.');
  }
  if (!state.organizations.some((organization) => organization.id === organizationId)) {
    return problem(403, 'NotAMember', 'The person is not a member of this organization.');
  }
  const position =
    request.headers()['last-event-id'] ?? new URL(request.url()).searchParams.get('after');
  const after = position === null ? latestSeq(state) : Number(position);
  const lines = state.events
    // The server leaves out what it does not know.
    .filter((event) => event.is_known !== false && event.seq > after)
    .toSorted((left, right) => left.seq - right.seq)
    .map((event) => `id: ${String(event.seq)}\ndata: ${JSON.stringify(event)}\n\n`);
  return {
    status: 200,
    contentType: 'text/event-stream',
    body: [`retry: ${String(feedRetryMs)}\n\n`, ...lines].join(''),
    headers: { 'cache-control': 'no-store' },
  };
}

function bodyOf(request: Request): Readonly<Record<string, unknown>> {
  const parsed: unknown = request.postDataJSON();
  // Safe: the board always sends JSON objects, and a test would fail on anything else anyway.
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

function credentialIdOf(body: Readonly<Record<string, unknown>>): string | undefined {
  const credential = body['credential'];
  if (typeof credential !== 'object' || credential === null || !('id' in credential)) {
    return undefined;
  }
  return typeof credential.id === 'string' ? credential.id : undefined;
}

function textOf(body: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' ? value.trim() : undefined;
}

let inviteCount = 0;

/** An open invite of the organization, made by the example person unless told otherwise. */
export function aFakeInvite(overrides: Partial<FakeInvite> = {}): FakeInvite {
  inviteCount += 1;
  return {
    id: `invite-example-${String(inviteCount)}`,
    created_by: 'user-example-1',
    created_at: fakeTime,
    expires_at: '2027-01-22T08:00:00.000Z',
    token_hash: '',
    ...overrides,
  };
}

/** A token as a link holds it. */
export function aLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

const invitesPath = /^\/v1\/orgs\/([^/]+)\/invites(?:\/([^/]+))?$/;
const maxOpenInvites = 20;

/** Lists, makes and revokes invites, as the server does once the person is a member. */
function answerInvites(
  state: FakeState,
  request: Request,
  [, organizationId = '', inviteId]: RegExpExecArray,
): FakeAnswer {
  if (state.organizations.find(({ id }) => id === organizationId)?.role !== 'admin') {
    return problem(403, 'AdminRequired', 'Only an organization admin may do this.');
  }
  if (inviteId !== undefined) {
    if (!state.invites.some(({ id }) => id === inviteId)) {
      return problem(404, 'InviteNotFound', 'The organization has no such open invite.');
    }
    state.invites = state.invites.filter(({ id }) => id !== inviteId);
    return {
      ...{ status: 204, contentType: 'application/json', body: '' },
      headers: eventSeqHeader(state),
    };
  }
  const shown = ({ id, created_by, created_at, expires_at }: FakeInvite) => ({
    ...{ id, created_by, created_at, expires_at },
  });
  if (request.method() === 'GET') {
    return json(200, { items: state.invites.map(shown) });
  }
  if (state.invites.length >= maxOpenInvites) {
    return problem(409, 'TooManyInvites', 'An organization has at most 20 open invites.');
  }
  const invite = aFakeInvite({
    created_by: state.person.id,
    token_hash: textOf(bodyOf(request), 'token_hash') ?? '',
  });
  state.invites.push(invite);
  return json(201, shown(invite), eventSeqHeader(state));
}

/** The hash an admin's browser sends for a link's token. */
export function hashOfLinkToken(token: string): string {
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest('base64url');
}

const linkNotUsable = () =>
  problem(404, 'InviteNotUsable', 'This invite link can’t be used. Ask for a new one.');

/** Uses a link up and makes the person a member. */
function joinWith(state: FakeState, token: string, link: FakeLink): FakeOrganization {
  state.links.delete(token);
  const organization = { ...link.organization, role: 'member' } as const;
  state.organizations = [...state.organizations, organization];
  return organization;
}

const runnersPath =
  /^\/v1\/orgs\/([^/]+)\/(runner-pairings|runners|agent-profile)(?:\/([^/]+)(?:\/(approve))?)?$/;

/** Lists, approves and revokes runners, and edits the agent profile, as the server does, once the person is a member. */
function answerRunners(
  api: FakeApi,
  request: Request,
  [, , collection, id, action]: RegExpExecArray,
): FakeAnswer {
  const { state } = api;
  const route = `${request.method()} ${collection ?? ''}${id === undefined ? '' : '/:id'}${action === undefined ? '' : `/${action}`}`;
  switch (route) {
    case 'GET runner-pairings':
      return json(200, {
        items: state.pairings.map(({ id, name, requested_at, expires_at }) => ({
          id,
          name,
          requested_at,
          expires_at,
        })),
      });
    case 'GET agent-profile':
      return json(200, state.agentProfile);
    case 'PUT agent-profile': {
      const { revision } = state.agentProfile;
      if (request.headers()['if-match'] !== `"${String(revision)}"`) {
        return problem(412, 'AgentProfileChanged', 'Someone edited the profile meanwhile.');
      }
      // Safe: the page checks what it sends, and a test reads the result back.
      const engines = bodyOf(request) as Omit<FakeAgentProfile, 'revision'>;
      state.agentProfile = { ...engines, revision: revision + 1 };
      return json(200, state.agentProfile, eventSeqHeader(state));
    }
    case 'GET runners':
      return json(200, { items: state.runners, next_cursor: null });
    case 'POST runner-pairings/:id/approve': {
      const pairing = state.pairings.find((candidate) => candidate.id === id);
      if (pairing === undefined) {
        return problem(404, 'PairingNotFound', 'There is no such request to pair a runner.');
      }
      const typed = (textOf(bodyOf(request), 'code') ?? '').replace(/[\s-]/g, '').toUpperCase();
      if (typed !== pairing.code) {
        return problem(422, 'PairingCodeMismatch', 'That is not the code in the runner’s log.');
      }
      state.pairings = state.pairings.filter((candidate) => candidate !== pairing);
      const now = new Date().toISOString();
      state.runners = [
        ...state.runners,
        aFakeRunner({ name: pairing.name, last_seen_at: now, paired_at: now }),
      ];
      return json(200, {
        id: pairing.id,
        name: pairing.name,
        requested_at: pairing.requested_at,
        expires_at: pairing.expires_at,
        approved_at: now,
      });
    }
    case 'DELETE runners/:id': {
      if (!state.runners.some((runner) => runner.id === id)) {
        return problem(404, 'RunnerNotFound', 'The organization has no such runner.');
      }
      state.runners = state.runners.filter((runner) => runner.id !== id);
      return { status: 204, contentType: 'application/json', body: '' };
    }
    default:
      return problem(404, 'NotFound', `No route matches ${request.method()} ${collection ?? ''}.`);
  }
}

const projectsPath = /^\/v1\/orgs\/([^/]+)\/projects$/;
const importPath = /^\/v1\/orgs\/[^/]+\/projects\/([^/]+)\/imports\/(bundle|url)$/;
const summaryPath = /^\/v1\/orgs\/[^/]+\/projects\/([^/]+)\/summary$/;
const ticketsPath = /^\/v1\/orgs\/([^/]+)\/projects\/([^/]+)\/tickets(?:\/([^/]+)(\/events)?)?$/;

const ticketWritePath =
  /^\/v1\/orgs\/([^/]+)\/projects\/([^/]+)\/tickets(?:\/([^/]+)(?:\/(ready|labels)(?:\/([^/]+))?)?)?$/;

/** What a new draft or an edit sends: the page checks it, and a test reads the result back. */
function ticketFieldsOf(request: Request): Partial<FakeTicket> {
  const { title, description, lane, acceptance_criteria, blocker_ids } = bodyOf(request);
  // Safe: the board always sends these five, and a test would fail on anything else.
  return { title, description, lane, acceptance_criteria, blocker_ids } as Partial<FakeTicket>;
}

/** Creates a draft, edits it, marks it ready, or changes a label, as the server does. */
function writeTicket(
  state: FakeState,
  request: Request,
  [, , projectId = '', ticketId, action, label = '']: RegExpExecArray,
): FakeAnswer {
  const answerWith = (status: number, ticket: FakeTicket, type: string, fields?: string[]) => {
    state.tickets = [...state.tickets.filter(({ id }) => id !== ticket.id), ticket].toSorted(
      (left, right) => (left.id < right.id ? -1 : 1),
    );
    state.events.push(
      aFakeEvent(ticket, type, fields === undefined ? {} : { payload: { fields } }),
    );
    return json(status, ticket, eventSeqHeader(state));
  };
  if (ticketId === undefined) {
    const created = aFakeTicket({ id: projectId }, 'draft', ticketFieldsOf(request));
    return answerWith(201, created, 'ticket.created');
  }
  const ticket = state.tickets.find(({ id }) => id === ticketId);
  if (ticket === undefined) {
    return problem(404, 'TicketNotFound', 'The project has no ticket with that ID.');
  }
  if (action === 'labels') {
    const name = decodeURIComponent(label);
    const others = ticket.labels.filter((other) => other.toLowerCase() !== name.toLowerCase());
    const labels = request.method() === 'PUT' ? [...others, name].toSorted() : others;
    return answerWith(200, { ...ticket, labels }, 'ticket.edited', ['labels']);
  }
  if (ticket.status !== 'draft') {
    return problem(409, 'TicketNotDraft', 'Only a draft can be edited.');
  }
  if (request.headers()['if-match'] !== `"${String(ticket.revision)}"`) {
    return problem(412, 'TicketChanged', 'Someone changed the ticket after it was read.');
  }
  if (action === 'ready') {
    const ready = { ...ticket, status: 'ready', ready_at: fakeTime };
    return answerWith(200, ready, 'ticket.marked_ready');
  }
  const edited = { ...ticket, ...ticketFieldsOf(request), revision: ticket.revision + 1 };
  return answerWith(200, edited, 'ticket.edited', ['title']);
}

/** A ticket, its history a page at a time, or the project's tickets, as the path asks. */
function readTickets(
  state: FakeState,
  url: URL,
  [, , projectId, ticketId, events]: RegExpExecArray,
): FakeAnswer {
  const inProject = state.tickets.filter((ticket) => ticket.project_id === projectId);
  if (ticketId === undefined) {
    // One page holds them all: the board's tests don't need a second one.
    return json(200, { items: inProject, next_cursor: null }, eventSeqHeader(state));
  }
  const ticket = inProject.find((candidate) => candidate.id === ticketId);
  if (ticket === undefined) {
    return problem(404, 'TicketNotFound', 'The project has no ticket with that ID.');
  }
  if (events === undefined) {
    return json(200, ticket, eventSeqHeader(state));
  }
  // The fake's cursor is readable; the real one is opaque, and the board never builds one.
  const before = Number(url.searchParams.get('cursor')?.replace('before-', '') ?? Infinity);
  const limit = Number(url.searchParams.get('limit') ?? 50);
  const older = state.events
    .filter((event) => event.payload.ticket_id === ticketId && event.seq < before)
    .toSorted((left, right) => right.seq - left.seq);
  const items = older.slice(0, limit);
  const last = items.at(-1);
  return json(200, {
    items: items.map((event) => (event.is_known === false ? { ...event, payload: {} } : event)),
    next_cursor: older.length > limit && last !== undefined ? `before-${String(last.seq)}` : null,
  });
}

const reviewPath =
  /^\/v1\/orgs\/[^/]+\/projects\/[^/]+\/tickets\/([^/]+)\/(?:review|reviews\/([^/]+)\/(diff|approve|request-changes))$/;

/** A review as the API sends it: everything but the diff's files. */
function reviewOf(review: FakeReview): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(review).filter(([field]) => field !== 'files'));
}

/** A ticket's latest review, a review's diff, or a person's decision on one. */
function answerReview(
  api: FakeApi,
  request: Request,
  [, ticketId, reviewId, action]: RegExpExecArray,
): FakeAnswer {
  const { state } = api;
  if (reviewId === undefined) {
    const latest = state.reviews.filter((review) => review.ticket_id === ticketId).at(-1);
    if (latest === undefined) {
      return problem(404, 'ReviewNotFound', 'The ticket has no review.');
    }
    return json(200, { review: reviewOf(latest), author: null, checks: [] }, eventSeqHeader(state));
  }
  const found = state.reviews.find(
    (review) => review.id === reviewId && review.ticket_id === ticketId,
  );
  if (found === undefined) {
    return problem(404, 'ReviewNotFound', 'The ticket has no review with that ID.');
  }
  if (action === 'diff') {
    return json(200, {
      ...{ review_id: found.id, commit: found.commit, base_commit: found.base_commit },
      ...{ complete: true, files: found.files },
    });
  }
  const body = bodyOf(request);
  const commit = textOf(body, 'commit');
  const idempotencyKey = request.headers()['idempotency-key'] ?? '';
  api.decisions.push({ reviewId, body, idempotencyKey });
  if (commit !== found.commit) {
    return problem(409, 'ReviewCommitMismatch', 'The review is of another commit.');
  }
  if (found.status !== 'open') {
    return problem(409, 'ReviewClosed', 'The review is closed.');
  }
  found.status = 'decided';
  found.decision = {
    kind: action === 'approve' ? 'approved' : 'changes_requested',
    comment: action === 'approve' ? null : (textOf(body, 'comment')?.trim() ?? null),
    decided_by: state.person.id,
    decided_at: '2027-01-15T08:05:00.000Z',
  };
  return json(200, { review: reviewOf(found) }, eventSeqHeader(state));
}

const membersPath = /^\/v1\/orgs\/([^/]+)\/(?:(former-members)|members(?:\/([^/]+)(\/role)?)?)$/;

/** Everyone in the organization, the person signed in included. */
function membersOf(state: FakeState, organizationId: string): readonly FakeMember[] {
  const own = state.organizations.find(({ id }) => id === organizationId);
  const me = { ...state.person, role: own?.role ?? 'member', joined_at: fakeTime };
  return [me, ...state.otherMembers];
}

/** The organization's people, or a change of one, decided as the server does. */
function answerMembers(
  state: FakeState,
  request: Request,
  [, organizationId = '', formerMembers, userId]: RegExpExecArray,
): FakeAnswer {
  if (formerMembers !== undefined) {
    return json(200, { items: state.formerMembers, next_cursor: null });
  }
  const members = membersOf(state, organizationId);
  if (userId === undefined) {
    return json(200, { items: members, next_cursor: null });
  }
  const isSelf = userId === state.person.id;
  const isAdmin = state.organizations.find(({ id }) => id === organizationId)?.role === 'admin';
  const removes = request.method() === 'DELETE';
  if (!isAdmin && !(removes && isSelf)) {
    return problem(403, 'AdminRequired', 'Only an organization admin may do this.');
  }
  const member = members.find(({ id }) => id === userId);
  if (member === undefined) {
    return problem(404, 'MemberNotFound', 'The organization has no such member.');
  }
  const role = removes ? undefined : bodyOf(request)['role'] === 'admin' ? 'admin' : 'member';
  const admins = members.filter((other) => other.role === 'admin').length;
  if (member.role === 'admin' && role !== 'admin' && admins === 1) {
    return problem(409, 'LastAdmin', 'An organization needs at least one admin.');
  }
  if (role === undefined) {
    if (isSelf) {
      state.organizations = state.organizations.filter(({ id }) => id !== organizationId);
    } else {
      state.otherMembers = state.otherMembers.filter(({ id }) => id !== userId);
      state.formerMembers.push({
        ...{ id: userId, display_name: member.display_name, left_at: fakeTime },
      });
    }
    return {
      status: 204,
      contentType: 'application/json',
      body: '',
      headers: eventSeqHeader(state),
    };
  }
  if (isSelf) {
    state.organizations = state.organizations.map((organization) =>
      organization.id === organizationId ? { ...organization, role } : organization,
    );
  } else {
    state.otherMembers = state.otherMembers.map((other) =>
      other.id === userId ? { ...other, role } : other,
    );
  }
  return json(200, { ...member, role }, eventSeqHeader(state));
}

function createProject(api: FakeApi, request: Request): FakeAnswer {
  const body = bodyOf(request);
  const name = textOf(body, 'name') ?? '';
  const key = (textOf(body, 'key') ?? '').toUpperCase();
  const seed = body['seed'];
  if (name === '') {
    return problem(422, 'InvalidName', 'The project name must be 1 to 200 characters.');
  }
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) {
    return problem(422, 'InvalidProjectKey', 'The project key must be 2 to 10 letters and digits.');
  }
  if (api.state.projects.some((project) => project.key === key)) {
    return problem(
      409,
      'ProjectKeyTaken',
      'This organization already has a project with that key.',
    );
  }
  if (seed !== undefined && !api.state.seeds.some((known) => known.name === seed)) {
    return problem(422, 'UnknownSeed', 'There is no such seed.');
  }
  const project = aFakeProject({
    ...{ name, key, seed: typeof seed === 'string' ? seed : null },
    import:
      body['import'] === true
        ? { max_bytes: 512 * 1024 * 1024, allowed_hosts: [], attempt: null }
        : null,
  });
  api.state.projects.push(project);
  return json(201, project);
}

/** Starts an import, which then waits for the test to move it on. */
function startImport(
  api: FakeApi,
  request: Request,
  [, projectId, way]: RegExpExecArray,
): FakeAnswer {
  const project = api.state.projects.find(({ id }) => id === projectId);
  if (project?.import === undefined || project.import === null) {
    return problem(409, 'ProjectNotImported', 'This project was not created to import one.');
  }
  const idempotencyKey = request.headers()['idempotency-key'] ?? '';
  const body = way === 'url' ? bodyOf(request) : undefined;
  if (body === undefined) {
    api.uploads.push(idempotencyKey);
  } else {
    api.clones.push({ body, idempotencyKey });
  }
  const count = api.uploads.length + api.clones.length;
  const attempt: FakeImportAttempt = {
    ...{ id: `import-${String(count)}`, status: 'running', phase: 'queued' },
    url: typeof body?.['url'] === 'string' ? body['url'] : null,
    ...{ bytes: 1, reason: null, message: null, requested_at: fakeTime, ended_at: null },
  };
  project.import.attempt = attempt;
  return json(202, attempt);
}

function answer(api: FakeApi, request: Request): FakeAnswer {
  const { state } = api;
  const path = new URL(request.url()).pathname;
  const route = `${request.method()} ${path}`;
  const review = reviewPath.exec(path);
  if (review !== null) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    if (request.method() === 'GET') {
      return answerReview(api, request, review);
    }
    const idempotencyKey = request.headers()['idempotency-key'] ?? '';
    const replay = api.answered.get(idempotencyKey);
    if (replay !== undefined) {
      return replay;
    }
    const decided = answerReview(api, request, review);
    api.answered.set(idempotencyKey, decided);
    return decided;
  }
  const started = request.method() === 'POST' ? importPath.exec(path) : null;
  if (started !== null) {
    return state.signedIn
      ? startImport(api, request, started)
      : problem(401, 'Unauthenticated', 'Nobody is signed in.');
  }
  const summary = request.method() === 'GET' ? summaryPath.exec(path) : null;
  if (summary !== null) {
    const unread = { summary: null, test_advice: { kind: 'none', pipeline_file: null } };
    return json(200, state.summaries.get(summary[1] ?? '') ?? unread);
  }
  const tickets = request.method() === 'GET' ? ticketsPath.exec(path) : null;
  if (tickets !== null) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    if (!state.organizations.some((organization) => organization.id === tickets[1])) {
      return problem(403, 'NotAMember', 'The person is not a member of this organization.');
    }
    return readTickets(state, new URL(request.url()), tickets);
  }
  const written = request.method() === 'GET' ? null : ticketWritePath.exec(path);
  if (written !== null) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    const idempotencyKey = request.headers()['idempotency-key'] ?? '';
    const replay = api.answered.get(idempotencyKey);
    if (replay !== undefined) {
      return replay;
    }
    const answered = writeTicket(state, request, written);
    api.answered.set(idempotencyKey, answered);
    return answered;
  }
  const runners = runnersPath.exec(path);
  if (runners !== null) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    if (!state.organizations.some((organization) => organization.id === runners[1])) {
      return problem(403, 'NotAMember', 'The person is not a member of this organization.');
    }
    if (request.method() !== 'GET') {
      const idempotencyKey = request.headers()['idempotency-key'] ?? '';
      const replay = api.answered.get(idempotencyKey);
      if (replay !== undefined) {
        return replay;
      }
      const changed = answerRunners(api, request, runners);
      api.answered.set(idempotencyKey, changed);
      return changed;
    }
    return answerRunners(api, request, runners);
  }
  const invites = invitesPath.exec(path);
  if (invites !== null) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    const key = request.headers()['idempotency-key'];
    const replay = key === undefined ? undefined : api.answered.get(key);
    if (replay !== undefined) {
      return replay;
    }
    const answered = answerInvites(state, request, invites);
    if (key !== undefined) {
      api.answered.set(key, answered);
    }
    return answered;
  }
  const people = membersPath.exec(path);
  if (people !== null) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    if (!state.organizations.some((organization) => organization.id === people[1])) {
      return problem(403, 'NotAMember', 'The person is not a member of this organization.');
    }
    return answerMembers(state, request, people);
  }
  const organizationId = projectsPath.exec(path)?.[1];
  if (organizationId !== undefined) {
    if (!state.signedIn) {
      return problem(401, 'Unauthenticated', 'Nobody is signed in.');
    }
    if (!state.organizations.some((organization) => organization.id === organizationId)) {
      return problem(403, 'NotAMember', 'The person is not a member of this organization.');
    }
    if (request.method() === 'GET') {
      return json(200, { items: state.projects, next_cursor: null });
    }
    const idempotencyKey = request.headers()['idempotency-key'] ?? '';
    api.projectCreations.push({ body: bodyOf(request), idempotencyKey });
    const replay = api.answered.get(idempotencyKey);
    if (replay !== undefined) {
      return replay;
    }
    const created = createProject(api, request);
    api.answered.set(idempotencyKey, created);
    return created;
  }
  switch (route) {
    case 'GET /v1/seeds':
      return state.signedIn
        ? json(200, { items: state.seeds })
        : problem(401, 'Unauthenticated', 'Nobody is signed in.');

    case 'GET /v1/me':
      return state.signedIn
        ? json(200, { user: state.person, organizations: state.organizations })
        : problem(401, 'Unauthenticated', 'Nobody is signed in.');

    case 'POST /v1/auth/sign-up/options': {
      const displayName = textOf(bodyOf(request), 'display_name') ?? '';
      if (displayName === '') {
        return problem(422, 'InvalidName', 'The display name must be 1 to 200 characters.');
      }
      state.person = { ...state.person, display_name: displayName };
      return json(200, {
        challenge_id: 'challenge-sign-up',
        public_key: {
          rp: { id: 'localhost', name: 'crewboard' },
          user: {
            id: randomBytes(16).toString('base64url'),
            name: displayName,
            displayName,
          },
          challenge: challenge(),
          pubKeyCredParams: [
            { type: 'public-key', alg: -8 },
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          timeout: 60_000,
          attestation: 'none',
          excludeCredentials: [],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          extensions: { credProps: true },
        },
      });
    }

    case 'POST /v1/auth/sign-up': {
      if (state.passkeyAlreadyRegistered) {
        return problem(409, 'PasskeyAlreadyRegistered', 'The passkey is already registered.');
      }
      const body = bodyOf(request);
      api.lastSignUp = body;
      const credentialId = credentialIdOf(body);
      if (credentialId !== undefined) {
        state.knownCredentials.add(credentialId);
      }
      const organization = {
        ...exampleOrganization,
        name: textOf(body, 'organization_name') ?? state.person.display_name,
      };
      state.organizations = [organization];
      state.signedIn = true;
      return json(201, { user: state.person, organization });
    }

    case 'POST /v1/auth/sign-up/invite': {
      const body = bodyOf(request);
      const credentialId = credentialIdOf(body) ?? '';
      if (state.passkeyAlreadyRegistered || state.knownCredentials.has(credentialId)) {
        return problem(409, 'PasskeyAlreadyRegistered', 'The passkey is already registered.');
      }
      const token = textOf(body, 'token') ?? '';
      const link = state.links.get(token);
      if (link === undefined) {
        return linkNotUsable();
      }
      api.lastSignUp = body;
      state.knownCredentials.add(credentialId);
      state.organizations = [];
      const organization = joinWith(state, token, link);
      // The session's cookie is lost with the answer.
      state.signedIn = !state.losesNextJoin;
      return json(201, { user: state.person, organization });
    }

    case 'POST /v1/invite/lookup': {
      const link = state.links.get(textOf(bodyOf(request), 'token') ?? '');
      return link === undefined
        ? linkNotUsable()
        : json(200, {
            organization: link.organization,
            invited_by: { display_name: link.invited_by },
            expires_at: '2027-01-22T08:00:00.000Z',
          });
    }

    case 'POST /v1/invite/accept': {
      if (!state.signedIn) {
        return problem(401, 'Unauthenticated', 'Nobody is signed in.');
      }
      const token = textOf(bodyOf(request), 'token') ?? '';
      const link = state.links.get(token);
      if (link === undefined) {
        return linkNotUsable();
      }
      const own = state.organizations.find(({ id }) => id === link.organization.id);
      return json(200, {
        organization: own ?? joinWith(state, token, link),
        already_member: own !== undefined,
      });
    }

    case 'POST /v1/auth/sign-in/options':
      return json(200, {
        challenge_id: 'challenge-sign-in',
        public_key: {
          challenge: challenge(),
          rpId: 'localhost',
          timeout: 60_000,
          userVerification: 'required',
          allowCredentials: [],
        },
      });

    case 'POST /v1/auth/sign-in': {
      const credentialId = credentialIdOf(bodyOf(request));
      if (credentialId === undefined || !state.knownCredentials.has(credentialId)) {
        return problem(401, 'SignInFailed', 'Signing in with this passkey failed.');
      }
      state.signedIn = true;
      return json(200, { user: state.person });
    }

    case 'POST /v1/auth/sign-out':
      if (!state.signedIn) {
        return problem(401, 'Unauthenticated', 'Nobody is signed in.');
      }
      state.signedIn = false;
      return { status: 204, contentType: 'application/json', body: '' };

    default:
      return problem(404, 'NotFound', `No route matches ${route}.`);
  }
}

/** A request about briefs or runs: signed in only, and each write answered once per key. */
async function answerPlanRequest(api: FakeApi, request: Request): Promise<FakeAnswer> {
  if (!api.state.signedIn) {
    return problem(401, 'Unauthenticated', 'Nobody is signed in.');
  }
  if (request.method() !== 'POST') {
    return answerPlans(api.plans, request, latestSeq(api.state));
  }
  const idempotencyKey = request.headers()['idempotency-key'] ?? '';
  const replay = api.answered.get(idempotencyKey);
  if (replay !== undefined) {
    return replay;
  }
  await new Promise((resolve) => setTimeout(resolve, api.state.decisionDelayMs));
  const answered = answerPlans(api.plans, request, latestSeq(api.state));
  api.answered.set(idempotencyKey, answered);
  return answered;
}

/** Installs the fake API on the page. By default nobody is signed in and nothing is registered. */
export async function aFakeApi(
  page: Page,
  overrides: Partial<Omit<FakeState, 'knownCredentials'>> = {},
): Promise<FakeApi> {
  const api: FakeApi = {
    state: {
      person: examplePerson,
      organizations: [exampleOrganization],
      otherMembers: [],
      formerMembers: [],
      invites: [],
      links: new Map(),
      losesNextJoin: false,
      signedIn: false,
      knownCredentials: new Set(),
      passkeyAlreadyRegistered: false,
      projects: [],
      summaries: new Map(),
      seeds: exampleSeeds,
      tickets: [],
      events: [],
      pairings: [],
      runners: [],
      agentProfile: {
        ...{ revision: 0, planner: ['sim'], builder: ['sim'], qa: ['sim'] },
        limits: fakeRoleLimits,
      },
      reviews: [],
      decisionDelayMs: 0,
      ...overrides,
    },
    requests: [],
    lastSignUp: undefined,
    projectCreations: [],
    uploads: [],
    clones: [],
    decisions: [],
    answered: new Map(),
    plans: noFakePlans(),
    holdFeed: () => {
      let release: () => void = () => undefined;
      feedGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        feedGate = undefined;
        release();
      };
    },
  };
  let feedGate: Promise<void> | undefined;
  await page.route(
    (url) => url.pathname.startsWith('/v1/'),
    async (route: Route) => {
      const request = route.request();
      const url = new URL(request.url());
      api.requests.push({
        method: request.method(),
        path: url.pathname,
        search: url.search,
        headers: request.headers(),
      });
      const feed = request.method() === 'GET' ? feedPath.exec(url.pathname) : null;
      if (feed !== null) {
        await feedGate;
        await route.fulfill(readFeed(api.state, request, feed[1] ?? ''));
        return;
      }
      if (isPlanPath(url.pathname)) {
        await route.fulfill(await answerPlanRequest(api, request));
        return;
      }
      if (request.method() === 'POST' && reviewPath.test(url.pathname)) {
        await new Promise((resolve) => setTimeout(resolve, api.state.decisionDelayMs));
      }
      const answered = answer(api, request);
      if (api.state.losesNextJoin && url.pathname === '/v1/auth/sign-up/invite') {
        api.state.losesNextJoin = false;
        await route.abort('connectionreset');
        return;
      }
      await route.fulfill(answered);
    },
  );
  return api;
}

export const exampleOrganizations = {
  example: exampleOrganization,
  demo: { id: 'org-demo-2', name: 'Demo Labs', role: 'member' },
} as const satisfies Record<string, FakeOrganization>;
