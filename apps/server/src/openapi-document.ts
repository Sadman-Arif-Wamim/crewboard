import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './auth/unavailable.ts';
import { buildServer } from './server.ts';

/**
 * The server's OpenAPI description, built from the same route schemas the server runs with. No
 * request is ever handled, so the dependencies are stubs that fail if called.
 */
export async function buildOpenApiDocument(): Promise<unknown> {
  const app = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () =>
        Promise.reject(new Error('The OpenAPI document is built without a database.')),
      auth: unavailableAuthDeps(),
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
  try {
    await app.ready();
    return app.swagger();
  } finally {
    await app.close();
  }
}

/** The committed form of the document: two-space JSON ending in a newline, stable byte for byte. */
export function serializeOpenApiDocument(document: unknown): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
