import { expect, test } from '@playwright/test';

// The phase 0 gate, with sign-in.e2e.ts: the stack that `docker compose up` starts runs the
// worker and the server, both healthy, and the server serves the board. The global setup has
// already waited for every container's own health check; these ask over the published ports, as
// an operator would.

const workerHealthPort = process.env['CREWBOARD_WORKER_HEALTH_PORT'] ?? '8081';

test('the worker is running and polling Temporal', async ({ request }) => {
  const response = await request.get(`http://localhost:${workerHealthPort}/healthz`);
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok', worker: 'RUNNING' });
});

test('the server is ready and reaches its database', async ({ request }) => {
  const response = await request.get('/readyz');
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok' });
});

test('the server serves the board', async ({ request }) => {
  const response = await request.get('/index.html');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toMatch(/^text\/html/);
});
