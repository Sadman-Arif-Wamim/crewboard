import { describe, expect, it } from 'vitest';
import type { TelemetryConfig } from './config.ts';
import { registerGauge } from './metrics.ts';
import { startTelemetry } from './telemetry.ts';
import { createRecordingExporter } from './testing.ts';

const config: TelemetryConfig = {
  otlpEndpoint: 'http://127.0.0.1:4318',
  environment: 'example-environment',
  traceSampleRatio: 1,
};

// The SDK registers itself process-wide, so this file starts it exactly once.
describe('registerGauge', () => {
  it('serves gauges in Prometheus format, leaves out empty readings, and fails a scrape when one throws', async () => {
    const telemetry = startTelemetry({
      serviceName: 'crewboard-example',
      serviceVersion: '1.2.3',
      config,
      spanExporter: createRecordingExporter().exporter,
    });
    try {
      registerGauge({
        name: 'crewboard.example.age_seconds',
        description: 'An example age.',
        unit: 's',
        observe: () => Promise.resolve(42.5),
      });
      registerGauge({
        name: 'crewboard.example.missing_seconds',
        description: 'Never read.',
        unit: 's',
        observe: () => Promise.resolve(undefined),
      });

      const text = await telemetry.metricsText();
      expect(text).toContain('# HELP crewboard_example_age_seconds An example age.');
      expect(text).toContain('# UNIT crewboard_example_age_seconds s');
      expect(text).toMatch(/^crewboard_example_age_seconds(\{[^}]*\})? 42\.5$/m);
      expect(text).not.toMatch(/^crewboard_example_missing_seconds[ {]/m);
      expect(text).toContain('service_name="crewboard-example"');

      registerGauge({
        name: 'crewboard.example.broken',
        description: 'Always fails.',
        unit: 's',
        observe: () => Promise.reject(new Error('example failure')),
      });
      await expect(telemetry.metricsText()).rejects.toThrow('Some metrics could not be read.');
    } finally {
      await telemetry.shutdown();
    }
  });
});
