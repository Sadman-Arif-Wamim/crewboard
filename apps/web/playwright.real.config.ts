import { defineConfig, devices } from '@playwright/test';

// One end-to-end run against the real server and Postgres, started beforehand by CI's
// Integration job with the built board (CREWBOARD_WEB_ROOT). Nothing here is faked.
const isCi = process.env['CI'] !== undefined;

export default defineConfig({
  testDir: './e2e/real',
  testMatch: '**/*.e2e.ts',
  forbidOnly: isCi,
  reporter: 'list',
  use: {
    baseURL: process.env['CREWBOARD_E2E_BASE_URL'] ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
