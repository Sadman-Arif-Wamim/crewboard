import { metrics } from '@opentelemetry/api';

export interface GaugeOptions {
  /** Dotted and ending in its unit, such as `crewboard.outbox.lag_seconds`. */
  readonly name: string;
  readonly description: string;
  /** A UCUM unit, such as `s`. */
  readonly unit: string;
  /** Reads the current value on every collection; `undefined` leaves the gauge out of that one. */
  readonly observe: () => Promise<number | undefined>;
}

/**
 * Registers a gauge that is read on every collection, such as a Prometheus scrape. It goes through
 * the OpenTelemetry API only, so it records nothing unless telemetry is running, and the code that
 * registers it never depends on an exporter.
 */
export function registerGauge(options: GaugeOptions): void {
  const gauge = metrics
    .getMeter('crewboard')
    .createObservableGauge(options.name, { description: options.description, unit: options.unit });
  gauge.addCallback(async (result) => {
    const value = await options.observe();
    if (value !== undefined) {
      result.observe(value);
    }
  });
}
