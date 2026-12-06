import { describe, expect, it } from 'vitest';
import { parseTelemetryConfig, withoutTrailingSlashes } from './config.ts';

describe('parseTelemetryConfig', () => {
  it('defaults to the Compose stack, recording every trace', () => {
    expect(parseTelemetryConfig({})).toEqual({
      ok: true,
      value: {
        otlpEndpoint: 'http://127.0.0.1:4318',
        environment: 'development',
        traceSampleRatio: 1,
      },
    });
  });

  it('reads every variable', () => {
    expect(
      parseTelemetryConfig({
        CREWBOARD_OTLP_ENDPOINT: 'https://otel.example.com:4318/',
        CREWBOARD_ENVIRONMENT: 'production',
        CREWBOARD_TRACE_SAMPLE_RATIO: '0.25',
        UNRELATED: 'ignored',
      }),
    ).toEqual({
      ok: true,
      value: {
        otlpEndpoint: 'https://otel.example.com:4318',
        environment: 'production',
        traceSampleRatio: 0.25,
      },
    });
  });

  it('accepts both ends of the sample ratio', () => {
    const ratios = ['0', '1', '1.0'].map((ratio) => {
      const config = parseTelemetryConfig({ CREWBOARD_TRACE_SAMPLE_RATIO: ratio });
      return config.ok ? config.value.traceSampleRatio : undefined;
    });
    expect(ratios).toEqual([0, 1, 1]);
  });

  it.each(['', ' ', '1.5', '-0.1', 'half', '1e-1'])(
    'rejects the sample ratio %j instead of reading it as a number',
    (ratio) => {
      const config = parseTelemetryConfig({ CREWBOARD_TRACE_SAMPLE_RATIO: ratio });
      expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toEqual([
        'CREWBOARD_TRACE_SAMPLE_RATIO',
      ]);
    },
  );

  it('reports every invalid variable at once, by name', () => {
    const config = parseTelemetryConfig({
      CREWBOARD_OTLP_ENDPOINT: 'grpc://otel.example.com:4317',
      CREWBOARD_ENVIRONMENT: 'Production Env',
      CREWBOARD_TRACE_SAMPLE_RATIO: '2',
    });
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable).sort()).toEqual([
      'CREWBOARD_ENVIRONMENT',
      'CREWBOARD_OTLP_ENDPOINT',
      'CREWBOARD_TRACE_SAMPLE_RATIO',
    ]);
  });

  it('never includes a variable value in its messages', () => {
    const config = parseTelemetryConfig({
      CREWBOARD_OTLP_ENDPOINT: 'ftp://example-secret-host',
    });
    expect(config.ok ? '' : config.error.message).not.toContain('example-secret-host');
    expect(config.ok ? '' : config.error.message).toContain('CREWBOARD_OTLP_ENDPOINT');
  });

  it('removes every trailing slash from the endpoint', () => {
    const config = parseTelemetryConfig({
      CREWBOARD_OTLP_ENDPOINT: `http://otel.example.com:4318/collector${'/'.repeat(10_000)}`,
    });
    expect(config.ok ? config.value.otlpEndpoint : undefined).toBe(
      'http://otel.example.com:4318/collector',
    );
  });

  it.each([
    ['many slashes and nothing else', '/'.repeat(100_000)],
    ['no scheme', 'otel.example.com:4318'],
    ['a scheme other than http or https', 'grpc://otel.example.com:4317'],
    ['credentials', 'http://example-user:example-password@otel.example.com:4318'],
    ['a query string', 'http://otel.example.com:4318?token=example-token'],
    ['a fragment', 'http://otel.example.com:4318#traces'],
  ])('rejects an endpoint with %s', (_case, endpoint) => {
    const config = parseTelemetryConfig({ CREWBOARD_OTLP_ENDPOINT: endpoint });
    expect(config.ok ? [] : config.error.issues.map((issue) => issue.variable)).toContain(
      'CREWBOARD_OTLP_ENDPOINT',
    );
    expect(config.ok ? '' : config.error.message).not.toContain('example-password');
    expect(config.ok ? '' : config.error.message).not.toContain('example-token');
  });
});

describe('withoutTrailingSlashes', () => {
  it('removes only trailing slashes', () => {
    expect(withoutTrailingSlashes('http://otel.example.com/a//b///')).toBe(
      'http://otel.example.com/a//b',
    );
    expect(withoutTrailingSlashes('http://otel.example.com')).toBe('http://otel.example.com');
  });

  it('handles empty input and input made only of slashes', () => {
    expect(withoutTrailingSlashes('')).toBe('');
    expect(withoutTrailingSlashes('/'.repeat(1_000_000))).toBe('');
  });

  it('handles a long run of slashes that does not end the string', () => {
    const value = `${'/'.repeat(1_000_000)}x`;
    expect(withoutTrailingSlashes(value)).toBe(value);
  });
});
