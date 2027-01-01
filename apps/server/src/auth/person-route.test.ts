import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../server.ts';
import { personRoute, personWrites, type PersonWrite } from './person-route.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from './unavailable.ts';

let server: FastifyInstance;

beforeEach(async () => {
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: unavailableAuthDeps(),
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
});

afterEach(async () => {
  await server.close();
});

describe('personRoute', () => {
  it('allowlists signing out and joining with an invite, and nothing else', () => {
    expect(personWrites).toEqual(['POST /v1/auth/sign-out', 'POST /v1/invite/accept']);
  });

  it('refuses to register an endpoint that is not allowlisted', () => {
    expect(() => {
      personRoute(server, () => Promise.reject(new Error('Not called.')), {
        // Safe: deliberately breaks the type, as code that slipped past the compiler would.
        route: 'POST /v1/tickets' as PersonWrite,
        summary: 'Not allowed',
        response: {},
        handler: () => Promise.reject(new Error('Not called.')),
      });
    }).toThrow(/not an allowlisted endpoint of a person/);
  });

  it('refuses a request nobody is signed in for', async () => {
    const response = await server.inject({ method: 'POST', url: '/v1/auth/sign-out' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'Unauthenticated' });
  });
});
