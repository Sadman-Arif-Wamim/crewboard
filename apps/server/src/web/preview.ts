import { fastify, type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { LogLevel } from '../config.ts';
import { registerErrorHandling } from '../http/error-handler.ts';
import { registerSecurityHeaders, securityHeaders } from '../http/security-headers.ts';
import { registerStaticSite } from './static-site.ts';

/**
 * A server that serves only the board's production build, with the same headers, fallback and
 * problem responses as the real server, and no API. The board's browser tests run against it
 * and answer API requests themselves, so they need no database.
 */
export async function buildPreviewServer(options: {
  readonly rootDir: string;
  readonly logLevel: LogLevel;
}): Promise<FastifyInstance> {
  const app = fastify({ logger: { level: options.logLevel } });
  // The error handling declares its problem responses as Zod schemas, as in server.ts.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // The real server's headers, as for http://localhost: no HSTS.
  registerSecurityHeaders(app, securityHeaders(['http://localhost']));
  registerErrorHandling(app);
  await registerStaticSite(app, { rootDir: options.rootDir });
  return app;
}
