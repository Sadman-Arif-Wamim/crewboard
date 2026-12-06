import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';

describe('parseConfig', () => {
  it('defaults to the Compose stack when nothing is set', () => {
    expect(parseConfig({})).toEqual({
      ok: true,
      value: {
        temporalAddress: '127.0.0.1:7233',
        temporalNamespace: 'default',
        taskQueue: 'crewboard-pipelines',
        logLevel: 'info',
        shutdownTimeoutMs: 10_000,
        health: { host: '127.0.0.1', port: 8081 },
      },
    });
  });

  it('reads every variable, converting numbers', () => {
    const config = parseConfig({
      CREWBOARD_TEMPORAL_ADDRESS: 'temporal.example.com:7233',
      CREWBOARD_TEMPORAL_NAMESPACE: 'example-namespace',
      CREWBOARD_TEMPORAL_TASK_QUEUE: 'example-queue',
      CREWBOARD_LOG_LEVEL: 'debug',
      CREWBOARD_SHUTDOWN_TIMEOUT_MS: '2500',
      CREWBOARD_WORKER_HEALTH_HOST: '0.0.0.0',
      CREWBOARD_WORKER_HEALTH_PORT: '9091',
      UNRELATED: 'ignored',
    });
    expect(config).toEqual({
      ok: true,
      value: {
        temporalAddress: 'temporal.example.com:7233',
        temporalNamespace: 'example-namespace',
        taskQueue: 'example-queue',
        logLevel: 'debug',
        shutdownTimeoutMs: 2500,
        health: { host: '0.0.0.0', port: 9091 },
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
    });
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable).sort()).toEqual([
      'CREWBOARD_LOG_LEVEL',
      'CREWBOARD_SHUTDOWN_TIMEOUT_MS',
      'CREWBOARD_TEMPORAL_ADDRESS',
      'CREWBOARD_TEMPORAL_NAMESPACE',
      'CREWBOARD_TEMPORAL_TASK_QUEUE',
      'CREWBOARD_WORKER_HEALTH_HOST',
      'CREWBOARD_WORKER_HEALTH_PORT',
    ]);
  });

  it('accepts health port 0, which lets the operating system pick a free port', () => {
    const config = parseConfig({ CREWBOARD_WORKER_HEALTH_PORT: '0' });
    expect(config.ok ? config.value.health.port : undefined).toBe(0);
  });

  it('rejects a negative health port', () => {
    expect(parseConfig({ CREWBOARD_WORKER_HEALTH_PORT: '-1' }).ok).toBe(false);
  });

  it('rejects an address without a port', () => {
    expect(parseConfig({ CREWBOARD_TEMPORAL_ADDRESS: 'temporal.example.com' }).ok).toBe(false);
  });

  it('never includes a variable value in its messages', () => {
    const config = parseConfig({ CREWBOARD_TEMPORAL_ADDRESS: 'example-secret-host' });
    expect(config.ok ? '' : config.error.message).not.toContain('example-secret-host');
    expect(config.ok ? '' : config.error.message).toContain('CREWBOARD_TEMPORAL_ADDRESS');
  });
});
