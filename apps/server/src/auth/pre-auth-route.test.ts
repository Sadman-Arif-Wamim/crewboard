import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../server.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './unavailable.ts';
import { preAuthRoute, preAuthWrites, type PreAuthWrite } from './pre-auth-route.ts';
import { unlimited } from '../http/rate-limit.ts';

const servers: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function aServer(): Promise<FastifyInstance> {
  const server = await buildServer(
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
  servers.push(server);
  return server;
}

describe('preAuthRoute', () => {
  it('allowlists exactly the sign-up and sign-in endpoints, and looking up an invite', () => {
    expect(preAuthWrites).toEqual([
      'POST /v1/auth/sign-up/options',
      'POST /v1/auth/sign-up',
      'POST /v1/auth/sign-up/invite',
      'POST /v1/auth/sign-in/options',
      'POST /v1/auth/sign-in',
      'POST /v1/invite/lookup',
    ]);
  });

  it('refuses to register an endpoint that is not allowlisted', async () => {
    const server = await aServer();
    expect(() => {
      preAuthRoute(server, {
        // Safe: deliberately breaks the type, as code that slipped past the compiler would.
        route: 'POST /v1/tickets' as PreAuthWrite,
        summary: 'Not allowed',
        limit: { limiter: unlimited, clientIpOf: (request) => request.ip },
        response: {},
        handler: async ({ reply }) => reply,
      });
    }).toThrow(/not an allowlisted pre-auth endpoint/);
  });

  it('leaves every other write to writeRoute', async () => {
    const server = await aServer();
    expect(() => server.post('/v1/auth/other', () => ({}))).toThrow(
      /registered without writeRoute/,
    );
  });
});
