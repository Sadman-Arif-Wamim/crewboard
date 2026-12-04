// The server's composition root: reads the configuration, wires real adapters to the server,
// starts it, and shuts it down gracefully on SIGTERM or SIGINT.
import { createPool, pingDatabase } from '@crewboard/db';
import { parseConfig } from './config.ts';
import { buildServer } from './server.ts';
import { shutDown } from './shutdown.ts';

const config = parseConfig(process.env);
if (!config.ok) {
  process.stderr.write(`${config.error.message}\n`);
  process.exit(1);
}
const { host, port, logLevel, shutdownTimeoutMs, databaseUrl } = config.value;

const app = await buildServer(
  { logLevel },
  { checkDatabase: (signal) => pingDatabase(pool, signal) },
);
const pool = createPool({
  connectionString: databaseUrl,
  applicationName: 'crewboard-server',
  onIdleConnectionError: (error) => {
    app.log.error({ err: error }, 'an idle database connection failed');
  },
});

let shuttingDown = false;
function onSignal(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  void shutDown(
    { stopServer: () => app.close(), closePool: () => pool.end() },
    shutdownTimeoutMs,
  ).then((outcome) => {
    if (outcome === 'stopped') {
      app.log.info('server stopped');
      return;
    }
    app.log.error({ shutdownTimeoutMs }, 'shutdown timed out; exiting anyway');
    process.exit(1);
  });
}
process.once('SIGTERM', onSignal);
process.once('SIGINT', onSignal);

await app.listen({ host, port });
