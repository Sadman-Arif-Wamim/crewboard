import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Browser tests against the production build, served by the server's own static-site code
// with its real headers and Content-Security-Policy. The tests answer API requests themselves
// (e2e/support/fake-api.ts), so no database is needed. `pnpm test:e2e` builds first.
const port = 4173;
const isCi = process.env['CI'] !== undefined;

export default defineConfig({
  testDir: './e2e/faked',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: isCi,
  reporter: 'list',
  use: {
    // localhost, not 127.0.0.1: passkeys are scoped to the relying-party ID localhost.
    baseURL: `http://localhost:${String(port)}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm --filter @crewboard/server run preview-web',
    url: `http://localhost:${String(port)}/index.html`,
    reuseExistingServer: !isCi,
    env: { CREWBOARD_WEB_ROOT: join(import.meta.dirname, 'dist'), CREWBOARD_PORT: String(port) },
  },
});
