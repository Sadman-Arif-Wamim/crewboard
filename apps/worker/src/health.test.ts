import { describe, expect, it } from 'vitest';
import { isMetricsScrape, respondToHealthCheck, type WorkerState } from './health.ts';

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

  it.each(['/', '/healthz/', '/readyz', '/metrics/', undefined])(
    'answers 404 for the path %s',
    (url) => {
      const response = respondToHealthCheck('GET', url, 'RUNNING');
      expect(response.statusCode).toBe(404);
      expect(response.body['detail']).toBe('Only /healthz and /metrics are served here.');
    },
  );

  it('refuses a method other than GET or HEAD on /metrics with 405', () => {
    const response = respondToHealthCheck('POST', '/metrics', 'RUNNING');
    expect(response.statusCode).toBe(405);
    expect(response.body['detail']).toBe('/metrics accepts GET and HEAD only.');
  });
});

describe('isMetricsScrape', () => {
  it.each([
    ['GET', '/metrics', true],
    ['HEAD', '/metrics?format=text', true],
    ['POST', '/metrics', false],
    ['GET', '/healthz', false],
    ['GET', '/metrics/', false],
  ] as const)('%s %s is a scrape: %s', (method, url, expected) => {
    expect(isMetricsScrape(method, url)).toBe(expected);
  });
});
