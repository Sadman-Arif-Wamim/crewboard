// In-memory storage for the identity use cases, for tests of this package and of the server. It
// keeps the guarantees of the Postgres one that the use cases rely on: challenges are taken once,
// credential IDs are unique, revoked sessions are never found, and removing a passkey revokes
// the sessions it signed in. Also a tracer that records the spans use cases start.
import {
  summaryFormat,
  ticketKey,
  type Challenge,
  type DraftTicket,
  type MembershipRole,
  type Project,
  type ProjectRepository,
  type OrganizationName,
  type Passkey,
  type RepositoryImport,
  type Session,
  type SignUpDecision,
  type StartedSession,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type ChallengeId,
  type ImportId,
  type OrgId,
  type ProjectId,
  type SessionId,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import { passkeyAlreadyRegistered } from './identity/errors.ts';
import type { IdentityStore, Person, SignedInStore } from './identity/ports.ts';
import type { ImportStore } from './projects/import-ports.ts';
import { projectKeyTaken, type ProjectReader, type ProjectStore } from './projects/ports.ts';
import {
  projectNotFound,
  type RepositoryReader,
  type RepositoryStore,
} from './projects/repository-ports.ts';
import type {
  MadeSummary,
  ProjectSummaryReader,
  ProjectSummaryStore,
} from './projects/summary-ports.ts';
import {
  ticketNotFound,
  type BlockerStore,
  type HistoryEvent,
  type TicketHistoryReader,
  type TicketReader,
  type TicketStore,
} from './tickets/ports.ts';
import type { Tracer } from './tracing.ts';

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface StoredSession {
  readonly session: Session;
  readonly revokedAtEpochMs: number | null;
}

/** Everything the in-memory store holds, for tests to inspect. */
export interface IdentityState {
  readonly people: Map<UserId, Person>;
  readonly organizations: Map<OrgId, OrganizationName>;
  readonly memberships: Map<string, MembershipRole>;
  /** By credential ID, in hex. */
  readonly passkeys: Map<string, Passkey>;
  /** By token, in hex. */
  readonly sessions: Map<string, StoredSession>;
  readonly challenges: Map<ChallengeId, Challenge>;
  /** Event types recorded per organization, in order. */
  readonly events: Map<OrgId, string[]>;
}

// An intersection, not an interface: the two ports share challenge methods with different
// parameters, which one implementation with an optional signal satisfies.
export type InMemoryIdentityStore = IdentityStore &
  SignedInStore & {
    readonly state: IdentityState;
    /** Adds an organization with `userId` as a member, as another sign-up or an invitation would. */
    addMembership(orgId: OrgId, name: OrganizationName, userId: UserId, role: MembershipRole): void;
  };

/** Runs `work`, unless `signal` has aborted: then rejects with its reason, as Postgres does. */
function unlessAborted<T>(signal: CancellationSignal | undefined, work: () => T): Promise<T> {
  return new Promise((resolve) => {
    signal?.throwIfAborted();
    resolve(work());
  });
}

function membershipKey(orgId: OrgId, userId: UserId): string {
  return `${orgId}/${userId}`;
}

/** Creates an empty in-memory identity store. */
export function createInMemoryIdentityStore(): InMemoryIdentityStore {
  const state: IdentityState = {
    people: new Map(),
    organizations: new Map(),
    memberships: new Map(),
    passkeys: new Map(),
    sessions: new Map(),
    challenges: new Map(),
    events: new Map(),
  };

  const startSessionIn = (started: StartedSession): void => {
    state.sessions.set(hexOf(started.token), { session: started.session, revokedAtEpochMs: null });
  };

  const passkeysOf = (userId: UserId): readonly Passkey[] =>
    [...state.passkeys.values()]
      .filter((passkey) => passkey.userId === userId)
      .sort((left, right) => left.createdAtEpochMs - right.createdAtEpochMs);

  const updateSession = (
    sessionId: SessionId,
    change: (stored: StoredSession) => StoredSession,
  ) => {
    for (const [token, stored] of state.sessions) {
      if (stored.session.id === sessionId) {
        state.sessions.set(token, change(stored));
      }
    }
  };

  const signUpIn = (decision: SignUpDecision, started: StartedSession) => {
    const credential = hexOf(decision.passkey.credentialId);
    if (state.passkeys.has(credential)) {
      return err(passkeyAlreadyRegistered);
    }
    state.people.set(decision.user.id, {
      id: decision.user.id,
      displayName: decision.user.displayName,
    });
    state.organizations.set(decision.organization.id, decision.organization.name);
    state.memberships.set(
      membershipKey(decision.membership.orgId, decision.membership.userId),
      decision.membership.role,
    );
    state.passkeys.set(credential, decision.passkey);
    state.events.set(
      decision.organization.id,
      decision.events.map((event) => event.type),
    );
    startSessionIn(started);
    return ok(undefined);
  };

  return {
    state,
    addMembership: (orgId, name, userId, role) => {
      state.organizations.set(orgId, name);
      state.memberships.set(membershipKey(orgId, userId), role);
    },
    saveChallenge: (challenge, signal?: CancellationSignal) =>
      unlessAborted(signal, () => {
        state.challenges.set(challenge.id, challenge);
      }),
    takeChallenge: (id, signal?: CancellationSignal) =>
      unlessAborted(signal, () => {
        const challenge = state.challenges.get(id);
        state.challenges.delete(id);
        return challenge;
      }),
    signUp: (decision: SignUpDecision, started, _traceId, signal) =>
      unlessAborted(signal, () => signUpIn(decision, started)),
    findPasskey: (credentialId, signal) =>
      unlessAborted(signal, () => state.passkeys.get(hexOf(credentialId))),
    recordSignIn: ({ passkey, signCount, started }, signal) =>
      unlessAborted(signal, () => {
        state.passkeys.set(hexOf(passkey.credentialId), {
          ...passkey,
          signCount,
          lastUsedAtEpochMs: started.session.createdAtEpochMs,
        });
        startSessionIn(started);
      }),
    findSession: (token, signal) =>
      unlessAborted(signal, () => {
        const stored = state.sessions.get(hexOf(token));
        return stored === undefined || stored.revokedAtEpochMs !== null
          ? undefined
          : stored.session;
      }),
    recordActivity: (sessionId, atEpochMs, signal) =>
      unlessAborted(signal, () => {
        updateSession(sessionId, (stored) => ({
          ...stored,
          session: { ...stored.session, lastSeenAtEpochMs: atEpochMs },
        }));
      }),
    roleOf: (orgId, userId, signal) =>
      unlessAborted(signal, () => state.memberships.get(membershipKey(orgId, userId))),
    findPerson: (userId, signal?: CancellationSignal) =>
      unlessAborted(signal, () => state.people.get(userId)),
    organizationsOf: (userId, signal) =>
      unlessAborted(signal, () =>
        [...state.memberships].flatMap(([key, role]) => {
          const [orgId, member] = key.split('/');
          const entry = [...state.organizations].find(([id]) => id === orgId);
          return member === userId && entry !== undefined
            ? [{ orgId: entry[0], name: entry[1], role }]
            : [];
        }),
      ),
    passkeysOf: (userId, signal) => unlessAborted(signal, () => passkeysOf(userId)),
    lockPasskeysOf: (userId) => Promise.resolve(passkeysOf(userId)),
    addPasskey: (passkey) => {
      const credential = hexOf(passkey.credentialId);
      if (state.passkeys.has(credential)) {
        return Promise.resolve(err(passkeyAlreadyRegistered));
      }
      state.passkeys.set(credential, passkey);
      return Promise.resolve(ok(undefined));
    },
    removePasskey: (passkey, atEpochMs) => {
      state.passkeys.delete(hexOf(passkey.credentialId));
      for (const [token, stored] of state.sessions) {
        if (stored.session.passkeyId === passkey.id && stored.revokedAtEpochMs === null) {
          state.sessions.set(token, { ...stored, revokedAtEpochMs: atEpochMs });
        }
      }
      return Promise.resolve();
    },
    revokeSession: (token, atEpochMs) => {
      const stored = state.sessions.get(hexOf(token));
      if (stored !== undefined && stored.revokedAtEpochMs === null) {
        state.sessions.set(hexOf(token), { ...stored, revokedAtEpochMs: atEpochMs });
      }
      return Promise.resolve();
    },
  };
}
/** Projects in memory, with every organization's events numbered from 1, as the event log does. */
export interface InMemoryProjectStore extends ProjectStore {
  readonly projects: readonly Project[];
  /** The projects whose repository is ready, in any organization. */
  readonly readyRepositories: Set<ProjectId>;
  /** Every attempt to import a repository, in the order they were made. */
  readonly imports: Map<ImportId, RepositoryImport>;
  /** The events recorded per organization, as `type@seq` with their trace IDs. */
  readonly events: Map<
    OrgId,
    { readonly type: string; readonly seq: number; readonly traceId: string }[]
  >;
}

/** Creates an empty in-memory project store. Keys are unique per organization, as in Postgres. */
export function createInMemoryProjectStore(): InMemoryProjectStore {
  const projects: Project[] = [];
  const events: InMemoryProjectStore['events'] = new Map();
  return {
    projects,
    readyRepositories: new Set(),
    imports: new Map(),
    events,
    create: (decision, traceId) => {
      const { project } = decision;
      if (projects.some((other) => other.orgId === project.orgId && other.key === project.key)) {
        return Promise.resolve(err(projectKeyTaken));
      }
      projects.push(project);
      const log = events.get(project.orgId) ?? [];
      const seq = log.length + 1;
      log.push({ type: decision.event.type, seq, traceId });
      events.set(project.orgId, log);
      return Promise.resolve(ok({ eventSeq: seq }));
    },
  };
}

/**
 * Reads what `store` holds, as the Postgres reader does: one organization's projects, in id
 * order, with that organization's latest event `seq`.
 */
export function createInMemoryProjectReader(store: InMemoryProjectStore): ProjectReader {
  return {
    list: (orgId, { afterId, limit }, signal) =>
      unlessAborted(signal, () => {
        const projects = store.projects
          .filter((project) => project.orgId === orgId)
          .filter((project) => afterId === undefined || project.id > afterId)
          .toSorted((left, right) => (left.id < right.id ? -1 : 1))
          .slice(0, limit);
        return {
          projects,
          readyRepositories: new Set(
            projects.map((project) => project.id).filter((id) => store.readyRepositories.has(id)),
          ),
          // A later attempt of a project replaces its earlier ones.
          latestImports: new Map(
            [...store.imports.values()].map((attempt) => [attempt.projectId, attempt]),
          ),
          eventSeq: store.events.get(orgId)?.length ?? 0,
        };
      }),
  };
}

/** Projects' summaries in memory; it reads those that `projects` holds. */
export interface InMemorySummaries extends ProjectSummaryStore, ProjectSummaryReader {
  readonly summaries: Map<ProjectId, MadeSummary & { readonly format: number }>;
}

export function createInMemorySummaries(projects: InMemoryProjectStore): InMemorySummaries {
  const summaries: InMemorySummaries['summaries'] = new Map();
  return {
    summaries,
    versionOf: (_orgId, projectId, signal) => unlessAborted(signal, () => summaries.get(projectId)),
    save: ({ projectId, commit, format, summary }, replaced, signal) =>
      unlessAborted(signal, () => {
        const stored = summaries.get(projectId);
        if (stored?.commit !== replaced?.commit || stored?.format !== replaced?.format) {
          return false;
        }
        summaries.set(projectId, { commit, format, summary });
        return true;
      }),
    summaryOf: (orgId, projectId, signal) =>
      unlessAborted(signal, () => {
        if (!projects.projects.some(({ id, orgId: org }) => id === projectId && org === orgId)) {
          return err(projectNotFound);
        }
        const stored = summaries.get(projectId);
        return ok(stored?.format === summaryFormat ? stored : undefined);
      }),
  };
}

/** Repositories in memory, beside the projects and events of `projects`. */
export interface InMemoryRepositoryStore extends RepositoryStore {
  readonly repositories: readonly ProjectRepository[];
}

/**
 * Creates an in-memory repository store for one organization's transaction, over `projects`,
 * whose event log it appends to. Like Postgres, it sees only that organization's projects.
 */
export function createInMemoryRepositoryStore(
  projects: InMemoryProjectStore,
  orgId: OrgId,
): InMemoryRepositoryStore {
  const repositories: ProjectRepository[] = [];
  const projectOf = (projectId: string): Project | undefined =>
    projects.projects.find((project) => project.orgId === orgId && project.id === projectId);
  return {
    repositories,
    startingPointOf: (projectId) => {
      const project = projectOf(projectId);
      return Promise.resolve(
        project === undefined ? err(projectNotFound) : ok(project.startingPoint),
      );
    },
    record: (decision, traceId) => {
      const { repository } = decision;
      if (repository.orgId !== orgId || projectOf(repository.projectId) === undefined) {
        return Promise.resolve(err(projectNotFound));
      }
      const recorded = repositories.find((other) => other.projectId === repository.projectId);
      if (recorded !== undefined) {
        return Promise.resolve(ok({ kind: 'already-recorded', repository: recorded }));
      }
      repositories.push(repository);
      projects.readyRepositories.add(repository.projectId);
      const log = projects.events.get(orgId) ?? [];
      const seq = log.length + 1;
      log.push({ type: decision.event.type, seq, traceId });
      projects.events.set(orgId, log);
      return Promise.resolve(ok({ kind: 'recorded', eventSeq: seq }));
    },
  };
}

/** Reads the repositories `projects` holds, seeing only the organization asked about. */
export function createInMemoryRepositoryReader(projects: InMemoryProjectStore): RepositoryReader {
  return {
    stateOf: (orgId, projectId, signal) =>
      unlessAborted(signal, () => {
        const project = projects.projects.find(({ id }) => id === projectId);
        return project?.orgId === orgId
          ? { projectKey: project.key, isReady: projects.readyRepositories.has(projectId) }
          : undefined;
      }),
  };
}

/** The import store for one organization's transaction, over what `projects` holds. */
export function createInMemoryImportStore(
  projects: InMemoryProjectStore,
  orgId: OrgId,
): ImportStore {
  const append = (type: string, traceId: string) => {
    const log = projects.events.get(orgId) ?? [];
    log.push({ type, seq: log.length + 1, traceId });
    projects.events.set(orgId, log);
    return { eventSeq: log.length };
  };
  return {
    lockProject: (projectId) => {
      const project = projects.projects.find(({ id }) => id === projectId);
      if (project?.orgId !== orgId) {
        return Promise.resolve(err(projectNotFound));
      }
      const running = [...projects.imports.values()].find(
        (attempt) => attempt.projectId === projectId && attempt.status === 'running',
      );
      return Promise.resolve(
        ok({
          origin: project.startingPoint,
          isRepositoryReady: projects.readyRepositories.has(projectId),
          running: running?.status === 'running' ? running : undefined,
        }),
      );
    },
    create: ({ attempt, event, replaced }, traceId) => {
      if (replaced !== undefined) {
        projects.imports.set(replaced.attempt.id, replaced.attempt);
        append(replaced.event.type, traceId);
      }
      projects.imports.set(attempt.id, attempt);
      return Promise.resolve(append(event.type, traceId));
    },
    findRunning: (importId) => {
      const attempt = projects.imports.get(importId);
      const isFound = attempt?.status === 'running' && attempt.orgId === orgId;
      return Promise.resolve(isFound ? attempt : undefined);
    },
    savePhase: (importId, phase, receivedBytes) => {
      const attempt = projects.imports.get(importId);
      if (attempt?.status !== 'running') {
        return Promise.resolve(false);
      }
      projects.imports.set(importId, { ...attempt, phase, bytes: receivedBytes ?? attempt.bytes });
      return Promise.resolve(true);
    },
    saveFailure: ({ attempt, event }, traceId) => {
      projects.imports.set(attempt.id, attempt);
      append(event.type, traceId);
      return Promise.resolve();
    },
    saveSuccess: (attempt) => {
      projects.imports.set(attempt.id, attempt);
      return Promise.resolve();
    },
  };
}

/** Tickets in memory, beside the projects and events of `projects`. */
export interface InMemoryTickets {
  /** Every organization's tickets, in the order they were created. */
  readonly tickets: readonly DraftTicket[];
  /** Every ticket that waits for others, mapped to the tickets it waits for. */
  readonly blockers: ReadonlyMap<TicketId, ReadonlySet<TicketId>>;
  /**
   * The store for one organization's transaction. Like Postgres, it sees only that
   * organization's projects, and appends to its event log in `projects`.
   */
  storeIn(orgId: OrgId): TicketStore;
  /** The blocker store for one organization's transaction, seeing only its projects. */
  blockerStoreIn(orgId: OrgId): BlockerStore;
}

/** Creates empty in-memory ticket storage over `projects`. */
export function createInMemoryTickets(projects: InMemoryProjectStore): InMemoryTickets {
  const tickets: DraftTicket[] = [];
  const blockers = new Map<TicketId, Set<TicketId>>();
  const hasProject = (orgId: OrgId, projectId: ProjectId) =>
    projects.projects.some((project) => project.orgId === orgId && project.id === projectId);
  const append = (orgId: OrgId, type: string, traceId: string) => {
    const log = projects.events.get(orgId) ?? [];
    log.push({ type, seq: log.length + 1, traceId });
    projects.events.set(orgId, log);
    return { eventSeq: log.length };
  };
  return {
    tickets,
    blockers,
    blockerStoreIn: (orgId) => ({
      lockProject: (projectId, ticketIds) => {
        if (!hasProject(orgId, projectId)) {
          return Promise.resolve(err(projectNotFound));
        }
        const inProject = tickets.filter((ticket) => ticket.projectId === projectId);
        const edges = new Map(
          inProject.flatMap((ticket) => {
            const waitsFor = blockers.get(ticket.id);
            return waitsFor === undefined ? [] : [[ticket.id, new Set(waitsFor)] as const];
          }),
        );
        const asked = inProject.filter((ticket) => ticketIds.includes(ticket.id));
        return Promise.resolve(
          ok({ edges, tickets: new Map(asked.map((ticket) => [ticket.id, ticket])) }),
        );
      },
      add: ({ payload }, traceId) => {
        blockers.set(
          payload.ticketId,
          new Set([...(blockers.get(payload.ticketId) ?? []), payload.blockerId]),
        );
        return Promise.resolve(append(orgId, 'ticket.blocker_added', traceId));
      },
      remove: ({ payload }, traceId) => {
        const waitsFor = blockers.get(payload.ticketId);
        waitsFor?.delete(payload.blockerId);
        if (waitsFor?.size === 0) {
          blockers.delete(payload.ticketId);
        }
        return Promise.resolve(append(orgId, 'ticket.blocker_removed', traceId));
      },
      latestEventSeq: () => Promise.resolve(projects.events.get(orgId)?.length ?? 0),
    }),
    storeIn: (orgId) => ({
      create: (decision, traceId) => {
        const { ticket } = decision;
        const project = projects.projects.find(
          (candidate) => candidate.orgId === orgId && candidate.id === ticket.projectId,
        );
        if (project === undefined) {
          return Promise.resolve(err(projectNotFound));
        }
        const before = tickets.filter((other) => other.projectId === project.id).length;
        const key = ticketKey(project.key, before + 1);
        tickets.push({ ...ticket, key });
        let recorded = { eventSeq: projects.events.get(orgId)?.length ?? 0 };
        for (const event of decision.events) {
          recorded = append(orgId, event.type, traceId);
        }
        return Promise.resolve(ok({ key, ...recorded }));
      },
    }),
  };
}

/**
 * Reads what `tickets` holds, as the Postgres reader does: only the organization's own projects,
 * tickets in id order, and that organization's latest event `seq`.
 */
export function createInMemoryTicketReader(
  projects: InMemoryProjectStore,
  tickets: InMemoryTickets,
): TicketReader {
  const hasProject = (orgId: OrgId, projectId: string) =>
    projects.projects.some((project) => project.orgId === orgId && project.id === projectId);
  const eventSeqOf = (orgId: OrgId) => projects.events.get(orgId)?.length ?? 0;
  const blockerIdsOf = (ticketId: TicketId) =>
    [...(tickets.blockers.get(ticketId) ?? [])].toSorted();
  return {
    list: (orgId, projectId, { afterId, limit }, signal) =>
      unlessAborted(signal, () => {
        if (!hasProject(orgId, projectId)) {
          return err(projectNotFound);
        }
        const page = tickets.tickets
          .filter((ticket) => ticket.projectId === projectId)
          .filter((ticket) => afterId === undefined || ticket.id > afterId)
          .toSorted((left, right) => (left.id < right.id ? -1 : 1))
          .slice(0, limit);
        const blockers = new Map(
          page
            .map((ticket) => [ticket.id, blockerIdsOf(ticket.id)] as const)
            .filter(([, blockerIds]) => blockerIds.length > 0),
        );
        return ok({
          ...{ tickets: page, blockers, waiting: new Map() },
          eventSeq: eventSeqOf(orgId),
        });
      }),
    get: (orgId, projectId, ticketId, signal) =>
      unlessAborted(signal, () => {
        if (!hasProject(orgId, projectId)) {
          return err(projectNotFound);
        }
        const ticket = tickets.tickets.find(
          (candidate) => candidate.projectId === projectId && candidate.id === ticketId,
        );
        return ticket === undefined
          ? err(ticketNotFound)
          : ok({
              ...{ ticket, blockerIds: blockerIdsOf(ticket.id), waiting: new Map() },
              eventSeq: eventSeqOf(orgId),
            });
      }),
  };
}

/** An event in memory, filed under the organization and the ticket its stored payload names. */
export interface InMemoryHistoryEntry {
  readonly orgId: OrgId;
  readonly ticketId: TicketId;
  readonly event: HistoryEvent;
}

export interface InMemoryTicketHistory extends TicketHistoryReader {
  /** The events to read; tests add them in any order. */
  readonly entries: InMemoryHistoryEntry[];
}

/**
 * A ticket history reader over `tickets`, as the Postgres one reads: only the organization's own
 * projects and tickets, newest first, before `beforeSeq`, and that organization's latest `seq`.
 */
export function createInMemoryTicketHistory(
  projects: InMemoryProjectStore,
  tickets: InMemoryTickets,
): InMemoryTicketHistory {
  const entries: InMemoryHistoryEntry[] = [];
  return {
    entries,
    read: (orgId, projectId, ticketId, { beforeSeq, limit }, signal) =>
      unlessAborted(signal, () => {
        if (
          !projects.projects.some((project) => project.orgId === orgId && project.id === projectId)
        ) {
          return err(projectNotFound);
        }
        if (
          !tickets.tickets.some(
            (ticket) => ticket.projectId === projectId && ticket.id === ticketId,
          )
        ) {
          return err(ticketNotFound);
        }
        const events = entries
          .filter((entry) => entry.orgId === orgId && entry.ticketId === ticketId)
          .map((entry) => entry.event)
          .filter((event) => beforeSeq === undefined || event.seq < beforeSeq)
          .toSorted((left, right) => right.seq - left.seq)
          .slice(0, limit);
        return ok({ events, eventSeq: projects.events.get(orgId)?.length ?? 0 });
      }),
  };
}

/** A span the recording tracer kept. */
export interface RecordedSpan {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  /** The exception that failed the span, if one did. */
  readonly exception: unknown;
  readonly failed: boolean;
}

export interface RecordingTracer extends Tracer {
  /** The spans that have ended, in the order they ended. */
  readonly spans: readonly RecordedSpan[];
}

/** A tracer that keeps every span in memory, for tests that check what a use case recorded. */
export function createRecordingTracer(): RecordingTracer {
  const spans: RecordedSpan[] = [];
  return {
    spans,
    inActiveSpan: async (name, work) => {
      const attributes: Record<string, string> = {};
      let exception: unknown;
      let failed = false;
      try {
        return await work({
          setAttribute: (key, value) => {
            attributes[key] = value;
          },
          recordException: (error) => {
            exception = error;
            failed = true;
          },
        });
      } finally {
        spans.push({ name, attributes, exception, failed });
      }
    },
  };
}

export {
  createInMemoryAgentProfiles,
  type InMemoryAgentProfiles,
} from './agent-profiles/test-support.ts';
export { createInMemoryBriefs, type InMemoryBriefs } from './plans/test-support.ts';
export { createInMemoryPipelines, type InMemoryPipelines } from './pipelines/test-support.ts';
export { exampleTicketKey } from './tickets/test-support.ts';
export { createInMemoryRunners, type InMemoryRunners } from './runners/test-support.ts';
export {
  createInMemoryRunBranches,
  createInMemoryStageJobs,
  exampleJobTicket,
  type InMemoryRunBranches,
  type InMemoryStageJobs,
} from './stage-jobs/test-support.ts';
export {
  anAgentRun,
  createInMemoryAgentTools,
  createInMemoryDependencyReader,
  type InMemoryAgentTools,
} from './agent-tools/test-support.ts';
