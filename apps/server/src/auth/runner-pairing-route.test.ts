import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerWriteGuard } from '../http/idempotency.ts';
import {
  runnerPairingRoute,
  runnerPairingWrites,
  type RunnerPairingWrite,
} from './runner-pairing-route.ts';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function anApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerWriteGuard(app);
  apps.push(app);
  return app;
}

describe('runnerPairingRoute', () => {
  it('allowlists exactly asking to pair and claiming', () => {
    expect(runnerPairingWrites).toEqual([
      'POST /v1/orgs/:org_id/runner-pairings',
      'POST /v1/orgs/:org_id/runner-pairings/:pairing_id/claim',
    ]);
  });

  it('refuses to register an endpoint that is not allowlisted', () => {
    expect(() => {
      runnerPairingRoute(anApp(), {
        // Safe: deliberately breaks the type, as code that slipped past the compiler would.
        route: 'POST /v1/orgs/:org_id/runners' as RunnerPairingWrite,
        summary: 'Not allowed',
        params: z.object({ org_id: z.string() }),
        response: {},
        handler: async ({ reply }) => reply,
      });
    }).toThrow(/not an allowlisted runner pairing endpoint/);
  });

  it('passes the write guard, and answers without an Origin, a session or an idempotency key', async () => {
    const app = anApp();
    runnerPairingRoute(app, {
      route: 'POST /v1/orgs/:org_id/runner-pairings',
      summary: 'Asks to pair',
      params: z.object({ org_id: z.string() }),
      body: z.object({ name: z.string() }),
      response: { 201: z.object({ org_id: z.string(), name: z.string() }) },
      handler: async ({ reply, params, body }) =>
        reply.code(201).send({ org_id: params.org_id, name: body.name }),
    });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/orgs/org-example/runner-pairings',
      payload: { name: 'build-box' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ org_id: 'org-example', name: 'build-box' });
  });

  it('still refuses any other write registered without writeRoute', () => {
    expect(() => anApp().post('/v1/orgs/:org_id/runners', () => ({}))).toThrow(
      /registered without writeRoute/,
    );
  });
});
