import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';

const orgId = '01936d8a-0000-7000-8000-000000000001';
const required = {
  CREWBOARD_RUNNER_SERVER_URL: 'http://server:8080',
  CREWBOARD_RUNNER_ORG_ID: orgId,
  CREWBOARD_RUNNER_DATA_DIR: '/data',
};

function issuesOf(environment: Record<string, string>): readonly string[] {
  const config = parseConfig(environment);
  return config.ok ? [] : config.error.issues.map((issue) => issue.variable);
}

describe('parseConfig', () => {
  it('applies defaults when only the required variables are set', () => {
    expect(parseConfig(required)).toEqual({
      ok: true,
      value: {
        serverUrl: 'http://server:8080',
        orgId,
        name: 'runner-1',
        dataDir: '/data',
        maxBundleBytes: 1_073_741_824,
        logLevel: 'info',
        shutdownTimeoutMs: 10_000,
        claims: { idlePollMs: 5_000, maxBackoffMs: 60_000 },
      },
    });
  });

  it('reads every variable, converting numbers and trimming the URL’s trailing slash', () => {
    expect(
      parseConfig({
        CREWBOARD_RUNNER_SERVER_URL: 'https://crewboard.example.com/',
        CREWBOARD_RUNNER_ORG_ID: orgId,
        CREWBOARD_RUNNER_NAME: 'build-box',
        CREWBOARD_RUNNER_DATA_DIR: '/var/lib/runner',
        CREWBOARD_LOG_LEVEL: 'debug',
        CREWBOARD_SHUTDOWN_TIMEOUT_MS: '2500',
        CREWBOARD_RUNNER_IDLE_POLL_MS: '1000',
        CREWBOARD_RUNNER_MAX_BACKOFF_MS: '30000',
        CREWBOARD_RUNNER_MAX_BUNDLE_BYTES: '2097152',
        HOSTNAME: 'ignored',
      }),
    ).toEqual({
      ok: true,
      value: {
        serverUrl: 'https://crewboard.example.com',
        orgId,
        name: 'build-box',
        dataDir: '/var/lib/runner',
        maxBundleBytes: 2_097_152,
        logLevel: 'debug',
        shutdownTimeoutMs: 2_500,
        claims: { idlePollMs: 1_000, maxBackoffMs: 30_000 },
      },
    });
  });

  it('names each missing required variable', () => {
    expect(issuesOf({})).toEqual([
      'CREWBOARD_RUNNER_SERVER_URL',
      'CREWBOARD_RUNNER_ORG_ID',
      'CREWBOARD_RUNNER_DATA_DIR',
    ]);
  });

  it('refuses a malformed URL, organization ID, name or data folder', () => {
    expect(issuesOf({ ...required, CREWBOARD_RUNNER_SERVER_URL: 'ftp://server' })).toEqual([
      'CREWBOARD_RUNNER_SERVER_URL',
    ]);
    expect(issuesOf({ ...required, CREWBOARD_RUNNER_ORG_ID: 'org-1' })).toEqual([
      'CREWBOARD_RUNNER_ORG_ID',
    ]);
    expect(issuesOf({ ...required, CREWBOARD_RUNNER_NAME: 'build\u0000box' })).toEqual([
      'CREWBOARD_RUNNER_NAME',
    ]);
    expect(issuesOf({ ...required, CREWBOARD_RUNNER_DATA_DIR: 'data' })).toEqual([
      'CREWBOARD_RUNNER_DATA_DIR',
    ]);
  });

  it('refuses a bundle cap under 1 MiB', () => {
    expect(issuesOf({ ...required, CREWBOARD_RUNNER_MAX_BUNDLE_BYTES: '1048575' })).toEqual([
      'CREWBOARD_RUNNER_MAX_BUNDLE_BYTES',
    ]);
  });

  it('never includes a variable’s value in its messages', () => {
    const config = parseConfig({ ...required, CREWBOARD_RUNNER_ORG_ID: 'secret-looking-value' });
    expect(config.ok ? '' : config.error.message).not.toContain('secret-looking-value');
  });
});
