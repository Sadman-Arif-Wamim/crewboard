import type { IdentityStore, SignedInStore } from '@crewboard/app';
import { parseCapabilityLifetime, parseLeaseDuration } from '@crewboard/domain';
import type { IdempotentWrites } from '@crewboard/db';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { createUseCaseTracer } from '@crewboard/telemetry';
import { unlimited } from '../http/rate-limit.ts';
import { createFeedHub } from '../feed/hub.ts';
import type { FeedDeps } from '../feed/routes.ts';
import { systemFeedTimers } from '../feed/timers.ts';
import type { BriefDeps } from '../routes/briefs.ts';
import type { ProjectDeps } from '../routes/projects.ts';
import type { ReviewDeps } from '../routes/reviews.ts';
import type { RunnerDeps } from '../routes/runners.ts';
import type { StageJobRouteConfig } from '../routes/stage-jobs.ts';
import type { TicketDeps } from '../routes/tickets.ts';
import type { AuthDeps } from './routes.ts';

function unavailable(): Promise<never> {
  return Promise.reject(new Error('Identity storage is not available here.'));
}

const store: IdentityStore & SignedInStore = {
  saveChallenge: unavailable,
  takeChallenge: unavailable,
  signUp: unavailable,
  findPasskey: unavailable,
  recordSignIn: unavailable,
  findSession: unavailable,
  recordActivity: unavailable,
  roleOf: unavailable,
  findPerson: unavailable,
  organizationsOf: unavailable,
  passkeysOf: unavailable,
  lockPasskeysOf: unavailable,
  addPasskey: unavailable,
  removePasskey: unavailable,
  revokeSession: unavailable,
};

const writes: IdempotentWrites = { run: unavailable };

/**
 * Auth dependencies whose storage fails if used, for building the server without a database:
 * the OpenAPI document, and tests of routes that never reach sign-in.
 */
export function unavailableAuthDeps(): AuthDeps {
  return {
    webAuthn: {
      rpId: 'localhost',
      rpName: 'crewboard',
      allowedOrigins: ['http://localhost:5173'],
    },
    clock: systemClock,
    ids: systemIdGenerator,
    random: systemRandom,
    identityStore: store,
    signedInStoreIn: () => store,
    members: {
      reader: { members: unavailable, formerMembers: unavailable },
      storeIn: () => ({
        lock: unavailable,
        changeRole: unavailable,
        remove: unavailable,
        latestEventSeq: unavailable,
      }),
    },
    invites: {
      reader: { openInvites: unavailable },
      storeIn: () => ({
        lock: unavailable,
        find: unavailable,
        create: unavailable,
        revoke: unavailable,
      }),
      gateway: { find: unavailable, join: unavailable },
    },
    idempotentWrites: writes,
    traceId: () => '0af7651916cd43dd8448eb211c80319c',
    tracer: createUseCaseTracer(),
    ceremonyLimiter: unlimited,
    inviteLimiter: unlimited,
    sessionLimiter: unlimited,
  };
}

/** Feed dependencies whose event log fails if read, for building the server without a database. */
export function unavailableFeedDeps(): FeedDeps {
  return {
    hub: createFeedHub(),
    events: {
      read: () => Promise.reject(new Error('The event log is not available here.')),
      lastSeq: () => Promise.reject(new Error('The event log is not available here.')),
    },
    limits: {
      heartbeatIntervalMs: 15_000,
      maxBufferedBytes: 262_144,
      drainTimeoutMs: 10_000,
      maxConcurrentReads: 4,
    },
    timers: systemFeedTimers,
  };
}

/** Project dependencies whose storage fails if used, for building the server without a database. */
export function unavailableProjectDeps(): ProjectDeps {
  const unavailable = () => Promise.reject(new Error('Project storage is not available here.'));
  return {
    importStoreIn: () => ({
      lockProject: unavailable,
      create: unavailable,
      findRunning: unavailable,
      savePhase: unavailable,
      saveFailure: unavailable,
      saveSuccess: unavailable,
    }),
    importUploads: { begin: unavailable, check: unavailable, handOver: unavailable },
    maxImportBytes: 1024 * 1024,
    importHosts: [],
    repositoryReader: { stateOf: unavailable },
    exporter: { build: unavailable },
    projectStoreIn: () => ({
      create: unavailable,
    }),
    projectReader: { list: unavailable },
  };
}

/** Brief dependencies that fail if used, for building the server without a database. */
export function unavailableBriefDeps(): BriefDeps {
  const unavailable = () => Promise.reject(new Error('Brief storage is not available here.'));
  return {
    briefStoreIn: () => ({
      repositoryReady: unavailable,
      insertBrief: unavailable,
      lockProject: unavailable,
      lockBrief: unavailable,
      findProposal: unavailable,
      countProposals: unavailable,
      saveProposal: unavailable,
      saveApproval: unavailable,
      saveRejection: unavailable,
      saveFailedPlanning: unavailable,
      ticketKeysOf: unavailable,
      latestEventSeq: unavailable,
    }),
    briefReader: { read: unavailable, list: unavailable, findJobWithBrief: unavailable },
  };
}

/** Review dependencies that fail if used, for building the server without a database or git. */
export function unavailableReviewDeps(): ReviewDeps {
  const unavailable = () => Promise.reject(new Error('Review storage is not available here.'));
  return {
    reviewStoreIn: () => ({
      lockTicket: unavailable,
      lockReview: unavailable,
      lockOpenReview: unavailable,
      insertReview: unavailable,
      saveDecision: unavailable,
      saveClosedReview: unavailable,
      latestEventSeq: unavailable,
    }),
    reviewReader: { latest: unavailable, find: unavailable },
    differ: { diff: unavailable },
  };
}

/** Stands in for every store of tickets, whatever its methods. */
function noTickets(): never {
  throw new Error('Ticket storage is not available here.');
}

/** Ticket dependencies whose storage fails if used, for building the server without a database. */
export function unavailableTicketDeps(): TicketDeps {
  return {
    ...unavailableReviewDeps(),
    ...unavailableBriefDeps(),
    ticketStoreIn: noTickets,
    ticketReader: {
      list: () => Promise.reject(new Error('Ticket storage is not available here.')),
      get: () => Promise.reject(new Error('Ticket storage is not available here.')),
    },
    ticketHistoryReader: {
      read: () => Promise.reject(new Error('Ticket storage is not available here.')),
    },
    ...{ blockerStoreIn: noTickets, draftStoreIn: noTickets, labelStoreIn: noTickets },
  };
}

/** Runner dependencies whose storage fails if used, for building the server without a database. */
export function unavailableRunnerDeps(): RunnerDeps {
  const unavailable = () => Promise.reject(new Error('Runner storage is not available here.'));
  return {
    registry: {
      requestPairing: unavailable,
      claimPairing: unavailable,
      listPendingPairings: unavailable,
      listRunners: unavailable,
      findByCredential: unavailable,
      recordSeen: unavailable,
    },
    runnerStoreIn: () => ({
      lockPairing: unavailable,
      recordWrongCode: unavailable,
      saveApproval: unavailable,
      lockRunner: unavailable,
      revoke: unavailable,
    }),
    codes: { matches: () => false },
    pairingLimiter: unlimited,
  };
}

export function unavailableStageJobDeps(): StageJobRouteConfig {
  const unavailable = () => Promise.reject(new Error('Stage job storage is not available here.'));
  const leaseDurationMs = parseLeaseDuration(30_000);
  if (!leaseDurationMs.ok) {
    throw new Error(leaseDurationMs.error.message);
  }
  const capabilityLifetimeMs = parseCapabilityLifetime(3_600_000);
  if (!capabilityLifetimeMs.ok) {
    throw new Error(capabilityLifetimeMs.error.message);
  }
  return {
    jobTraceparentIn: () => Promise.resolve(null),
    stageJobStoreIn: () => ({
      recordReport: unavailable,
      agentProfile: unavailable,
      lockNextDue: unavailable,
      lock: unavailable,
      testsPassedOnBase: unavailable,
      hasProposal: unavailable,
      saveClaim: unavailable,
      saveAbandoned: unavailable,
      saveRenewal: unavailable,
      saveRelease: unavailable,
      saveCompletion: unavailable,
    }),
    leaseDurationMs: leaseDurationMs.value,
    stageJobReader: { findJob: unavailable, findJobWithTicket: unavailable },
    bundler: { build: unavailable },
    progressStoreIn: () => ({ totals: unavailable, append: unavailable }),
    branches: { tipOf: unavailable, importBundle: unavailable },
    capabilityTokens: { sign: unavailable, verify: unavailable },
    capabilityLifetimeMs: capabilityLifetimeMs.value,
    agentTools: {
      log: { record: unavailable },
      dependencyReader: { dependenciesOf: unavailable },
      summaryReader: { summaryOf: unavailable },
      logIn: () => ({ record: unavailable }),
      artifactStoreIn: () => ({ countOf: unavailable, add: unavailable }),
      reviewStoreIn: () => ({ isRequested: unavailable, add: unavailable }),
      maxArtifactBytes: 256 * 1024,
    },
    agentCallLimiter: unlimited,
    maxBranchBytes: 1024 * 1024,
    tempDir: '/unavailable',
    runReader: { read: unavailable, readProgress: unavailable },
    traceUrlTemplate: undefined,
    progressHub: createFeedHub(),
    agentProfiles: {
      reader: { read: unavailable },
      storeIn: () => ({ lock: unavailable, save: unavailable }),
    },
  };
}
