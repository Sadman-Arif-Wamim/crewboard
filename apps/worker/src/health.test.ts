import { describe, expect, it } from 'vitest';
import { respondToHealthCheck, type WorkerState } from './health.ts';

describe('respondToHealthCheck', () => {
  it('reports healthy while the worker is running', () => {
    expect(respondToHealthCheck('GET', '/healthz', 'RUNNING')).toEqual({
      statusCode: 200,
      contentType: 'application/json',
      body: { status: 'ok', worker: 'RUNNING' },
    });
  });

  it.each<WorkerState>(['INITIALIZED', 'STOPPING', 'DRAINING', 'DRAINED', 'STOPPED', 'FAILED'])(
    'reports unavailable, naming the state, while the worker is %s',
    (state) => {
      expect(respondToHealthCheck('GET', '/healthz', state)).toEqual({
        statusCode: 503,
        contentType: 'application/problem+json',
        body: {
          type: 'about:blank',
          title: 'Service Unavailable',
          status: 503,
          detail: `The worker is ${state}.`,
          worker: state,
        },
      });
    },
  );

  it('answers HEAD like GET', () => {
    expect(respondToHealthCheck('HEAD', '/healthz', 'RUNNING').statusCode).toBe(200);
  });

  it('ignores a query string', () => {
    expect(respondToHealthCheck('GET', '/healthz?probe=1', 'RUNNING').statusCode).toBe(200);
  });

  it('refuses any other method with 405', () => {
    const response = respondToHealthCheck('POST', '/healthz', 'RUNNING');
    expect(response.statusCode).toBe(405);
    expect(response.contentType).toBe('application/problem+json');
  });

  it.each(['/', '/healthz/', '/readyz', undefined])('answers 404 for the path %s', (url) => {
    const response = respondToHealthCheck('GET', url, 'RUNNING');
    expect(response.statusCode).toBe(404);
    expect(response.body['status']).toBe(404);
  });
});
