import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';

/** The variables without a default. The password is a placeholder. */
const databaseUrl = 'postgres://crewboard_app:example-app-password@127.0.0.1:5432/crewboard';
const reposDir = '/var/lib/crewboard/repos';
const database = { CREWBOARD_DATABASE_URL: databaseUrl, CREWBOARD_REPOS_DIR: reposDir };

describe('parseConfig', () => {
  it('defaults to the Compose stack when only the database and repositories are set', () => {
    expect(parseConfig(database)).toEqual({
      ok: true,
      value: {
        temporalAddress: '127.0.0.1:7233',
        temporalNamespace: 'default',
        taskQueue: 'crewboard-pipelines',
        workflowBundlePath: undefined,
        logLevel: 'info',
        shutdownTimeoutMs: 10_000,
        health: { host: '127.0.0.1', port: 8081 },
        databaseUrl,
        databaseStartupTimeoutMs: 30_000,
        outbox: { pollIntervalMs: 5_000, drainTimeoutMs: 2_000 },
        progressRetentionDays: 180,
        repositories: { dir: reposDir, gitTimeoutMs: 30_000 },
        imports: { maxBytes: 512 * 1024 * 1024, timeoutMs: 600_000, allowedHosts: [] },
      },
    });
  });

  it('reads every variable, converting numbers', () => {
    const config = parseConfig({
      CREWBOARD_TEMPORAL_ADDRESS: 'temporal.example.com:7233',
      CREWBOARD_TEMPORAL_NAMESPACE: 'example-namespace',
      CREWBOARD_TEMPORAL_TASK_QUEUE: 'example-queue',
      CREWBOARD_WORKFLOW_BUNDLE_PATH: '/srv/example/workflows.js',
      CREWBOARD_LOG_LEVEL: 'debug',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '2500',
      CREWBOARD_WORKER_HEALTH_HOST: '0.0.0.0',
      CREWBOARD_WORKER_HEALTH_PORT: '9091',
      CREWBOARD_DATABASE_URL: databaseUrl,
      CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '5000',
      CREWBOARD_OUTBOX_POLL_INTERVAL_MS: '250',
      CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS: '1500',
      CREWBOARD_REPOS_DIR: '/srv/example/repos',
      CREWBOARD_GIT_TIMEOUT_MS: '4000',
      CREWBOARD_IMPORT_MAX_BYTES: '1048576',
      CREWBOARD_IMPORT_TIMEOUT_MS: '60000',
      CREWBOARD_IMPORT_ALLOWED_HOSTS: 'git.example.com, Code.Example.org',
      CREWBOARD_PROGRESS_RETENTION_DAYS: '30',
      UNRELATED: 'ignored',
    });
    expect(config).toEqual({
      ok: true,
      value: {
        temporalAddress: 'temporal.example.com:7233',
        temporalNamespace: 'example-namespace',
        taskQueue: 'example-queue',
        workflowBundlePath: '/srv/example/workflows.js',
        logLevel: 'debug',
        shutdownTimeoutMs: 2500,
        health: { host: '0.0.0.0', port: 9091 },
        databaseUrl,
        databaseStartupTimeoutMs: 5000,
        outbox: { pollIntervalMs: 250, drainTimeoutMs: 1500 },
        progressRetentionDays: 30,
        repositories: { dir: '/srv/example/repos', gitTimeoutMs: 4000 },
        imports: {
          maxBytes: 1_048_576,
          timeoutMs: 60_000,
          allowedHosts: ['git.example.com', 'code.example.org'],
        },
      },
    });
  });

  it('reports every invalid variable at once, by name', () => {
    const config = parseConfig({
      CREWBOARD_TEMPORAL_ADDRESS: 'http://temporal.example.com:7233',
      CREWBOARD_TEMPORAL_NAMESPACE: '',
      CREWBOARD_TEMPORAL_TASK_QUEUE: '',
      CREWBOARD_LOG_LEVEL: 'loud',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '0',
      CREWBOARD_WORKER_HEALTH_HOST: '',
      CREWBOARD_WORKER_HEALTH_PORT: '70000',
      CREWBOARD_DATABASE_URL: 'mysql://example.com/crewboard',
      CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '0',
      CREWBOARD_REPOS_DIR: 'repos',
      CREWBOARD_GIT_TIMEOUT_MS: '0',
      // More than a runner could fetch once the project has grown a little.
      CREWBOARD_IMPORT_MAX_BYTES: '1073741824',
      CREWBOARD_IMPORT_TIMEOUT_MS: '7200000',
      CREWBOARD_IMPORT_ALLOWED_HOSTS: '*.example.com',
    });
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable).sort()).toEqual([
      'CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS',
      'CREWBOARD_DATABASE_URL',
      'CREWBOARD_GIT_TIMEOUT_MS',
      'CREWBOARD_IMPORT_ALLOWED_HOSTS',
      'CREWBOARD_IMPORT_MAX_BYTES',
      'CREWBOARD_IMPORT_TIMEOUT_MS',
      'CREWBOARD_LOG_LEVEL',
      'CREWBOARD_REPOS_DIR',
      'CREWBOARD_SHUTDOWN_TIMEOUT_MS',
      'CREWBOARD_TEMPORAL_ADDRESS',
      'CREWBOARD_TEMPORAL_NAMESPACE',
      'CREWBOARD_TEMPORAL_TASK_QUEUE',
      'CREWBOARD_WORKER_HEALTH_HOST',
      'CREWBOARD_WORKER_HEALTH_PORT',
    ]);
  });

  it('rejects an outbox drain deadline at or above the shutdown timeout', () => {
    for (const drain of ['3000', '4000']) {
      const config = parseConfig({
        ...database,
        CREWBOARD_SHUTDOWN_TIMEOUT_MS: '3000',
        CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS: drain,
      });
      expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
        'CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS',
      ]);
    }
    const below = parseConfig({
      ...database,
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '3000',
      CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS: '2999',
    });
    expect(below.ok).toBe(true);
  });

  it('accepts health port 0, which lets the operating system pick a free port', () => {
    const config = parseConfig({ ...database, CREWBOARD_WORKER_HEALTH_PORT: '0' });
    expect(config.ok ? config.value.health.port : undefined).toBe(0);
  });

  it('rejects a negative health port', () => {
    expect(parseConfig({ ...database, CREWBOARD_WORKER_HEALTH_PORT: '-1' }).ok).toBe(false);
  });

  it('rejects an address without a port', () => {
    expect(
      parseConfig({ ...database, CREWBOARD_TEMPORAL_ADDRESS: 'temporal.example.com' }).ok,
    ).toBe(false);
  });

  it('never includes a variable value in its messages', () => {
    const config = parseConfig({ CREWBOARD_TEMPORAL_ADDRESS: 'example-secret-host' });
    expect(config.ok ? '' : config.error.message).not.toContain('example-secret-host');
    expect(config.ok ? '' : config.error.message).toContain('CREWBOARD_TEMPORAL_ADDRESS');
  });

  it('requires the repositories folder, as an absolute path', () => {
    for (const dir of [undefined, '', 'repos', './repos']) {
      const config = parseConfig({ CREWBOARD_DATABASE_URL: databaseUrl, CREWBOARD_REPOS_DIR: dir });
      expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
        'CREWBOARD_REPOS_DIR',
      ]);
    }
  });

  it('requires the database URL, without repeating a malformed one', () => {
    expect(parseConfig({}).ok).toBe(false);
    const config = parseConfig({ CREWBOARD_DATABASE_URL: 'example-secret-password' });
    expect(config.ok ? '' : config.error.message).not.toContain('example-secret-password');
    expect(config.ok ? '' : config.error.message).toContain('CREWBOARD_DATABASE_URL');
  });

  it.each(['0', '1', '-5', '1.5', 'a year'])('rejects %s days of progress retention', (days) => {
    const config = parseConfig({ ...database, CREWBOARD_PROGRESS_RETENTION_DAYS: days });
    expect(!config.ok && config.error.issues.map((issue) => issue.variable)).toEqual([
      'CREWBOARD_PROGRESS_RETENTION_DAYS',
    ]);
  });
});
