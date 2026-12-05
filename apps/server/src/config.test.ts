import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';

const databaseUrl = 'postgres://example-user:example-password@db.example.com:5432/crewboard';

describe('parseConfig', () => {
  it('applies defaults when only the database URL is set', () => {
    expect(parseConfig({ CREWBOARD_DATABASE_URL: databaseUrl })).toEqual({
      ok: true,
      value: {
        host: '127.0.0.1',
        port: 8080,
        logLevel: 'info',
        shutdownTimeoutMs: 10_000,
        databaseStartupTimeoutMs: 30_000,
        databaseUrl,
      },
    });
  });

  it('reads every variable, converting numbers', () => {
    const config = parseConfig({
      CREWBOARD_HOST: '0.0.0.0',
      CREWBOARD_PORT: '3000',
      CREWBOARD_LOG_LEVEL: 'debug',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '2500',
      CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '45000',
      CREWBOARD_DATABASE_URL: 'postgresql://db.example.com/crewboard',
      UNRELATED: 'ignored',
    });
    expect(config).toEqual({
      ok: true,
      value: {
        host: '0.0.0.0',
        port: 3000,
        logLevel: 'debug',
        shutdownTimeoutMs: 2500,
        databaseStartupTimeoutMs: 45_000,
        databaseUrl: 'postgresql://db.example.com/crewboard',
      },
    });
  });

  it('rejects a missing database URL', () => {
    const config = parseConfig({});
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
      'CREWBOARD_DATABASE_URL',
    ]);
  });

  it('reports every invalid variable at once, by name', () => {
    const config = parseConfig({
      CREWBOARD_PORT: '70000',
      CREWBOARD_LOG_LEVEL: 'loud',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '-1',
      CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '0',
      CREWBOARD_DATABASE_URL: 'https://db.example.com',
    });
    expect(config.ok).toBe(false);
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable).sort()).toEqual([
      'CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS',
      'CREWBOARD_DATABASE_URL',
      'CREWBOARD_LOG_LEVEL',
      'CREWBOARD_PORT',
      'CREWBOARD_SHUTDOWN_TIMEOUT_MS',
    ]);
  });

  it('never includes a variable value in its messages', () => {
    const config = parseConfig({ CREWBOARD_DATABASE_URL: 'mysql://user:example-password@db' });
    expect(config.ok ? '' : config.error.message).not.toContain('example-password');
    expect(config.ok ? '' : config.error.message).toContain('CREWBOARD_DATABASE_URL');
  });

  it('rejects a port that is not a whole number', () => {
    const config = parseConfig({ CREWBOARD_DATABASE_URL: databaseUrl, CREWBOARD_PORT: '80.5' });
    expect(config.ok).toBe(false);
  });
});
