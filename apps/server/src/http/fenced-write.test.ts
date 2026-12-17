import fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fencedRunnerRoute, fencingTokenField, registerFencedWriteGuard } from './fenced-write.ts';
import { registerWriteGuard, writeRoute, type WriteDeps } from './idempotency.ts';

const unavailable = () => Promise.reject(new Error('Not used before a request.'));
const deps: WriteDeps = { requestContextOf: unavailable, idempotentWrites: { run: unavailable } };
const caller = { kind: 'runner' as const, contextOf: unavailable };

function anApp() {
  const app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerWriteGuard(app);
  registerFencedWriteGuard(app);
  return app;
}

describe('the fenced write guard', () => {
  it('refuses a write on a stage job registered without fencedRunnerRoute', () => {
    const app = anApp();
    expect(() => {
      writeRoute(app, deps, {
        method: 'POST',
        url: '/v1/orgs/:org_id/stage-jobs/:job_id/finish',
        organization: 'path',
        summary: 'A write that skips the fencing check',
        response: { 204: z.null() },
        handler: () => Promise.resolve({ status: 204 }),
      });
    }).toThrow(/without fencedRunnerRoute/);
  });

  it('accepts one registered with fencedRunnerRoute, and the unfenced claim', () => {
    const app = anApp();
    expect(() => {
      fencedRunnerRoute(
        app,
        { ...deps, caller },
        {
          method: 'POST',
          url: '/v1/orgs/:org_id/stage-jobs/:job_id/finish',
          summary: 'A fenced write',
          body: z.object({ fencing_token: fencingTokenField }),
          response: { 204: z.null() },
          handler: () => Promise.resolve({ status: 204 }),
        },
      );
      writeRoute(app, deps, {
        method: 'POST',
        url: '/v1/orgs/:org_id/stage-jobs/claim',
        caller,
        summary: 'A claim, before any lease exists',
        response: { 204: z.null() },
        handler: () => Promise.resolve({ status: 204 }),
      });
    }).not.toThrow();
  });

  it('refuses to fence a route outside a stage job’s path', () => {
    expect(() => {
      fencedRunnerRoute(
        anApp(),
        { ...deps, caller },
        {
          method: 'POST',
          url: '/v1/orgs/:org_id/stage-jobs/claim',
          summary: 'Not about one job',
          body: z.object({ fencing_token: fencingTokenField }),
          response: { 204: z.null() },
          handler: () => Promise.resolve({ status: 204 }),
        },
      );
    }).toThrow(/not under a stage job's path/);
  });
});
