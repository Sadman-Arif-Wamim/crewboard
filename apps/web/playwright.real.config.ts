import { defineConfig, devices } from '@playwright/test';

// End-to-end runs against the real stack: Postgres, Temporal, the server serving the built board,
// and the worker, all from deploy/compose. The global setup starts the stack and waits until every
// service is healthy. Nothing here is faked; passkeys come from Chrome's virtual authenticator.
const isCi = process.env['CI'] !== undefined;

export default defineConfig({
  testDir: './e2e/real',
  testMatch: '**/*.e2e.ts',
  globalSetup: './e2e/real/global-setup.ts',
  forbidOnly: isCi,
  // One test at a time: two of them replace the stack's only runner.
  workers: 1,
  reporter: 'list',
  use: {
    // localhost, not 127.0.0.1: passkeys are scoped to the relying-party ID localhost.
    baseURL: process.env['CREWBOARD_E2E_BASE_URL'] ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
