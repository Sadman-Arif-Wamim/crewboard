import type { IdentityStore, SignedInStore } from '@crewboard/app';
import type { IdempotentWrites } from '@crewboard/db';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { createUseCaseTracer } from '@crewboard/telemetry';
import { createFeedHub } from '../feed/hub.ts';
import type { FeedDeps } from '../feed/routes.ts';
import { systemFeedTimers } from '../feed/timers.ts';
import type { ProjectDeps } from '../routes/projects.ts';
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
    idempotentWrites: writes,
    traceId: () => '0af7651916cd43dd8448eb211c80319c',
    tracer: createUseCaseTracer(),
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
  return {
    projectStoreIn: () => ({
      create: () => Promise.reject(new Error('Project storage is not available here.')),
    }),
    projectReader: {
      list: () => Promise.reject(new Error('Project storage is not available here.')),
    },
  };
}

/** Ticket dependencies whose storage fails if used, for building the server without a database. */
export function unavailableTicketDeps(): TicketDeps {
  return {
    ticketStoreIn: () => ({
      create: () => Promise.reject(new Error('Ticket storage is not available here.')),
    }),
    ticketReader: {
      list: () => Promise.reject(new Error('Ticket storage is not available here.')),
      get: () => Promise.reject(new Error('Ticket storage is not available here.')),
    },
    ticketHistoryReader: {
      read: () => Promise.reject(new Error('Ticket storage is not available here.')),
    },
    blockerStoreIn: () => {
      const unavailable = () => Promise.reject(new Error('Ticket storage is not available here.'));
      return {
        lockProject: unavailable,
        add: unavailable,
        remove: unavailable,
        latestEventSeq: unavailable,
      };
    },
  };
}
