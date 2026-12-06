// The worker's entry point. Telemetry only traces modules loaded after it starts, so this file
// statically imports configuration parsing alone, starts telemetry, then loads the rest.
import { parseTelemetryConfig, startTelemetry } from '@crewboard/telemetry';
import packageJson from '../package.json' with { type: 'json' };
import { parseConfig } from './config.ts';

const config = parseConfig(process.env);
const telemetryConfig = parseTelemetryConfig(process.env);
if (!config.ok || !telemetryConfig.ok) {
  for (const parsed of [config, telemetryConfig]) {
    if (!parsed.ok) {
      process.stderr.write(`${parsed.error.message}\n`);
    }
  }
  process.exit(1);
}

const telemetry = startTelemetry({
  serviceName: 'crewboard-worker',
  serviceVersion: packageJson.version,
  config: telemetryConfig.value,
});

const { startWorker } = await import('./start.ts');
await startWorker(config.value, telemetry);
