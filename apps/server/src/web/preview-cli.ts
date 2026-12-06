// Starts the preview server (preview.ts) for the board's browser tests.
// Usage: CREWBOARD_WEB_ROOT=<absolute path of apps/web/dist> CREWBOARD_PORT=<port>
import { buildPreviewServer } from './preview.ts';

const rootDir = process.env['CREWBOARD_WEB_ROOT'];
const port = Number(process.env['CREWBOARD_PORT'] ?? '4173');
if (rootDir === undefined || !Number.isInteger(port)) {
  process.stderr.write('Set CREWBOARD_WEB_ROOT to the built board and CREWBOARD_PORT to a port.\n');
  process.exit(1);
}

const app = await buildPreviewServer({ rootDir, logLevel: 'warn' });
// localhost, not 127.0.0.1: passkeys are scoped to the relying-party ID localhost.
await app.listen({ host: 'localhost', port });
